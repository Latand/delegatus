import { STRUCTURED_HOST_STAMP_ENV } from "@/lib/scanner/process";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import * as attemptRemoval from "./runtime/attemptTempRemoval";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { procBackend } from "@/lib/proc";
import { mappedFileIdentity } from "@/lib/processFileIdentity";
import { AgentRegistry, agentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests } from "@/lib/agent/registry";
import { plantKeepMarker, removeKeepMarkers } from "./runtime/keepMarker.testSupport";
import { protectedPathsFile } from "./maintenance/protectedPaths";
import { SWEEP_RSS_CAP_BYTES } from "./maintenance/limits";

import {
  isOwnedTempConsumerName,
  isOwnedTempName,
  recordTempSweep,
  runTempSweep,
  runTempSweepInHelper,
  discoverSweepRoots,
  scanProcesses,
  requestAttemptTempSweep,
  startTempSweep,
  stopTempSweep,
  sweepRoots,
  sweepStaleTempDirs as productionSweep,
  inspectTree,
  mountPointsUnder,
  type TempSweepOptions,
  tempSweepMaxAgeMs,
  tempSweepStatus,
  writableRoots,
  attemptTempJournalPath,
  finishTreeTrash,
  removeTreeViaTrash,
  readAttemptTempTrash,
  type ProcessScan,
  aliasedReferenceHold,
  isStrayTempName,
  observeTempProvenance,
  provenanceIdentity,
  strayTempPolicy,
  type TempProvenanceRow,
} from "./tempSweep";
import { openTempSweepProgress } from "./tempSweepProgress";
import { removeTreeWithinAttemptBudget } from "./runtime/attemptTempRemoval";
import { attemptProcessReferencesClear, attemptReferencesClear, RepositoryLinkInventory, warmCheckoutInventory } from "./runtime/attemptTempFilesystem";
import { runAttemptTempSweep } from "./runtime/attemptTempProduction";
import { seedWorkScratchFixture, WORK_TICK } from "./runtime/attemptTempProduction.testSupport";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const made: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  removeKeepMarkers();
  /* Only the children this file started, by the handle it kept. */
  await Promise.all(children.splice(0).map(child => new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  })));
  for (const directory of made.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  stopTempSweep();
});

/** A temp root of the test's own, standing in for /var/tmp. */
function tempRoot(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-temp-sweep-test-")));
  made.push(directory);
  return directory;
}

test.each(["fresh", "replay"])("a %s trash dispatch rechecks protection after the final callback", async mode => {
  const scratch = tempRoot(), directory = path.join(scratch, "llv-stage-protected");
  const file = protectedPathsFile(), journal = attemptTempJournalPath(directory);
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "payload"), "retained");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
  let trash = "";
  const dispatch = (target: string) => {
    trash = target;
    fs.writeFileSync(file, JSON.stringify({ paths: [{ path: target, reason: "late hold" }] }));
    return true;
  };
  try {
    if (mode === "fresh") {
      expect(await removeTreeViaTrash(directory, { journal, disposable: true, held: () => false, dispatch })).toBeFalse();
    } else {
      await expect(removeTreeViaTrash(directory, { journal, disposable: true, held: () => false,
        remove: async (_, start) => { start(); throw new Error("interrupted"); } })).rejects.toThrow("interrupted");
      expect(await finishTreeTrash(journal, () => false, undefined, undefined, true, dispatch)).toBeFalse();
    }
    expect(trash).not.toBe("");
    expect(fs.readFileSync(path.join(mode === "fresh" ? directory : trash, "payload"), "utf8")).toBe("retained");
  } finally {
    if (previous) fs.writeFileSync(file, previous);
    else fs.rmSync(file, { force: true });
  }
});

test("a process restart resolves an inode-claimed quarantine and completes its journaled removal", async () => {
  const scratch = tempRoot(), directory = path.join(scratch, "llv-stage-recovery"), trash = path.join(scratch, ".delegatus-trash-llv-stage-recovery-first");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "retained payload");
  const stat = fs.lstatSync(directory), identity = `${stat.dev}:${stat.ino}`;
  fs.renameSync(directory, trash);
  const journal = attemptTempJournalPath(directory);
  fs.writeFileSync(journal, JSON.stringify({ directory, trash, uid: stat.uid, identity, disposable: true }));
  const failAfterClaim = async (target: string, started: () => void) => removeTreeWithinAttemptBudget(target, started,
    (async () => { throw new Error("simulated process loss after inode claim"); }) as never, identity);
  await expect(finishTreeTrash(journal, () => false, failAfterClaim, () => true, true, () => true, true)).rejects.toThrow("simulated process loss");
  const recovered = readAttemptTempTrash(journal, scratch);
  expect(recovered?.identity).toBe(identity);
  expect(recovered?.trash).not.toBe(trash);
  expect(fs.readFileSync(path.join(recovered!.trash, "payload"), "utf8")).toBe("retained payload");
  expect(await finishTreeTrash(journal, () => false, undefined, () => true, true, () => true, true)).toBeTrue();
  expect(fs.existsSync(journal)).toBeFalse();
  expect(fs.readdirSync(scratch).filter(name => name.startsWith(".delegatus-trash-claim-"))).toEqual([]);
});

test.each(["repo-pipeline-fixture", "evidence-copy-fixture"])("a restarted removal completes a partial claim for %s", async name => {
  const root = tempRoot(), directory = path.join(root, name), journal = path.join(root, `${name}.json`);
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "partial"), "remove");
  fs.writeFileSync(path.join(directory, "remaining"), "keep until replay");
  const identity = `${fs.lstatSync(directory).dev}:${fs.lstatSync(directory).ino}`;
  const interrupted = async (target: string, started: () => void) => removeTreeWithinAttemptBudget(target, started,
    (async (_exe: string, args: string[], _opts: unknown) => {
      fs.unlinkSync(path.join(args[2]!, "partial"));
      throw new Error("owned remover interrupted");
    }) as never, identity);
  await expect(removeTreeViaTrash(directory, { journal, disposable: true, held: () => false, remove: interrupted })).rejects.toThrow("owned remover interrupted");
  expect(await finishTreeTrash(journal, () => false, undefined, undefined, true, () => true, true)).toBeTrue();
  expect(fs.existsSync(journal)).toBeFalse();
  expect(fs.readdirSync(root).some(file => file.startsWith(".delegatus-trash-claim-"))).toBeFalse();
});

/** A directory with a few entries, every modification time `ageMs` in the past. */
function aged(root: string, name: string, ageMs: number): string {
  const directory = path.join(root, name);
  fs.mkdirSync(path.join(directory, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(directory, "node_modules", "pkg", "index.js"), "x".repeat(8192));
  fs.writeFileSync(path.join(directory, "file.txt"), "export");
  const when = new Date(Date.now() - ageMs);
  for (const entry of [path.join(directory, "node_modules", "pkg", "index.js"), path.join(directory, "file.txt"), path.join(directory, "node_modules", "pkg"), path.join(directory, "node_modules"), directory]) {
    fs.utimesSync(entry, when, when);
  }
  return directory;
}

/** No running container, unless a case names its own inventory: no result here
 * depends on what this machine's Docker is running. */
const noContainers = async () => [];
const realSweep = (options: TempSweepOptions) => productionSweep({ containerMounts: noContainers, ...options });

// Legacy fixtures use utimes; the stat port dates their ctimes equally.
// New freshness cases below call realSweep with actual kernel timestamps.
const inspectByMtime: typeof inspectTree = (directory, settings) => inspectTree(directory, { ...settings, threshold: Infinity, stat: file => {
  const stat = fs.lstatSync(file); stat.ctimeMs = stat.mtimeMs; return stat;
} });
const sweepStaleTempDirs = (options: TempSweepOptions) => realSweep({ inspect: inspectByMtime, ...options });

async function started(child: ChildProcess): Promise<ChildProcess> {
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  /* The shell has to reach its `exec` before the fd or cwd exists. */
  await Bun.sleep(150);
  return child;
}

test("owned names are llv-* and three legacy test prefixes; shared roots, gate names and foreign names are not", () => {
  for (const name of ["llv-test-run-a1B2c3", "llv-registry-x", "llv-stage-abc", "llv-issue-1641-q", "pending-producer-a", "inflight-producer-b", "child-owner-c"]) {
    expect(isOwnedTempName(name)).toBeTrue();
    expect(isOwnedTempConsumerName(name)).toBeTrue();
  }
  for (const name of ["llv-spawn-sandbox", "llv-tmux-cwd", "llv-gate", "llv-", "rv2191-png", "rev-state", "pulse-PKdhtXMmr18n", "playwright_chromiumdev_profile-x", "claude-1000", "tmux-1000", "systemd-private-x", "delegatus-local-gate-", "delegatus-gate", "delegatus-local-gate-fixture", "delegatus-test-comparison-fixture", "merge-gate-state-fixture", "merge-privacy-state-fixture", "delegatus-cpu-wait.fixture"]) {
    expect(isOwnedTempName(name)).toBeFalse();
    expect(isOwnedTempConsumerName(name)).toBe(["llv-spawn-sandbox", "llv-tmux-cwd", "llv-gate"].includes(name));
  }
});

test.skipIf(process.platform !== "linux")("production sweep removes a proven ended agent tree and records live and unknown owners", async () => {
  const root = tempRoot();
  const make = (name: string) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    return directory;
  };
  const ended = make("agyc-ended"), live = make("agent-scratch-live"), running = make("agyc-running");
  const unknown = make("agyc-operator"), unrelated = make("unrelated"), young = make("agyc-young");
  const now = fs.statSync(ended).ctimeMs + 2 * DAY;
  fs.utimesSync(young, new Date(now), new Date(now));
  const previous = agentRegistry();
  const registry = new AgentRegistry(path.join(root, "registry.json"));
  setAgentRegistryForTests(registry);
  try {
    for (const [cwd, status] of [[ended, "dead"], [live, "dead"], [running, "live"], [young, "dead"]] as const) {
      registry.upsert({ key: { engine: "codex", sessionId: path.basename(cwd) }, artifactPath: path.join(cwd, "owner.jsonl"),
        cwd, status, host: null, accountId: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    }
    const child = spawn("sleep", ["60"], { cwd: live });
    children.push(child);
    await once(child, "spawn");
    const report = (await runTempSweepInHelper({ NODE_ENV: "test", LLV_TEMP_SWEEP: "on" }, {
      roots: [{ path: root, via: "" }], now: () => now, scan: scanProcesses(fixtureProcRoot([child])), containerMounts: noContainers,
    }))!;
    expect(report.errors).toEqual([]);
    expect(report.removed.map(row => row.path)).toEqual([ended]);
    expect(report.held?.map(row => [row.path, row.reason]).sort()).toEqual([
      [unknown, "agent-owner-unverified"], [running, "conversation_reference"], [live, "process_reference"],
    ].sort());
    expect(report.kept.young).toBe(1);
    expect(fs.existsSync(ended)).toBeFalse();
    expect([live, running, unknown, unrelated, young].every(directory => fs.existsSync(directory))).toBeTrue();
    expect(tempSweepStatus()?.heldCounts).toEqual({ "agent-owner-unverified": 1, conversation_reference: 1, process_reference: 1 });
  } finally {
    setAgentRegistryForTests(previous);
    registry.close();
  }
});

test.skipIf(process.platform !== "linux").each(["flag", "descriptor", "changed-conversation", "quarantine-flag"] as const)(
  "a late %s holds detached agent scratch after measurement", async kind => {
    const root = tempRoot(), directory = path.join(root, "agent-scratch-late");
    fs.mkdirSync(directory, { mode: 0o700 });
    const file = path.join(directory, "payload");
    fs.writeFileSync(file, "keep");
    const now = fs.statSync(file).ctimeMs + 2 * DAY;
    const proc = tempRoot();
    fs.mkdirSync(path.join(proc, "10", "ns"), { recursive: true });
    fs.symlinkSync("mnt:[1]", path.join(proc, "10", "ns", "mnt"));
    let held: string[] = [];
    const report = await realSweep({
      roots: [{ path: root, via: "" }], maxAgeMs: DAY, now: () => now,
      currentScan: () => {
        if (kind === "quarantine-flag" && !fs.existsSync(directory))
          fs.writeFileSync(path.join(proc, "10", "cmdline"), `tool\0--input=${file}\0`);
        return scanProcesses(proc);
      },
      conversationProtection: () => ({ held, ended: new Map([[directory, now - DAY]]) }),
      measure: async () => {
        if (kind === "flag") fs.writeFileSync(path.join(proc, "10", "cmdline"), `tool\0--input=${file}\0`);
        if (kind === "descriptor") {
          fs.mkdirSync(path.join(proc, "10", "fd"));
          fs.symlinkSync(file, path.join(proc, "10", "fd", "3"));
        }
        if (kind === "changed-conversation") held = [directory];
        return 0;
      },
    });
    expect(report.errors).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(report.held?.map(row => row.reason)).toEqual([kind === "changed-conversation" ? "conversation_reference" : "process_reference"]);
    expect(fs.readFileSync(file, "utf8")).toBe("keep");
  },
);

test.skipIf(process.platform !== "linux")("a reused path or a second mount view prevents agent ownership from being inferred", async () => {
  const root = tempRoot(), otherView = tempRoot();
  const recreated = path.join(root, "agyc-recreated"), ambiguous = path.join(root, "agent-scratch-ambiguous");
  for (const directory of [recreated, ambiguous, otherView + ambiguous]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const born = fs.lstatSync(recreated).birthtimeMs;
  const now = Date.now() + 2 * DAY;
  const report = await realSweep({
    roots: [{ path: root, via: "" }, { path: root, via: otherView }], maxAgeMs: DAY, now: () => now,
    scan: { ownNamespace: null, processes: [] }, mountPoints: () => [],
    conversationProtection: () => ({ held: [], ended: new Map([[recreated, Math.floor(born) - 1], [ambiguous, now - DAY]]) }),
  });
  expect(report.errors).toEqual([]);
  expect(report.removed).toEqual([]);
  expect(report.held?.map(row => [row.path, row.reason]).sort()).toEqual([
    [recreated, "agent-owner-unverified"], [ambiguous, "agent-owner-unverified"], [ambiguous, "agent-owner-unverified"],
  ].sort());
  expect([recreated, ambiguous, otherView + ambiguous].every(directory => fs.existsSync(directory))).toBeTrue();
});

test.skipIf(process.platform !== "linux").each(["ended", "retained"] as const)(
  "a gate sandbox is checked against its real allocation journal after the owner exits (%s)", async outcome => {
    const root = tempRoot();
    const directory = path.join(root, "delegatus-local-gate-A1b2C3");
    const imitation = path.join(root, "delegatus-local-gate-D4e5F6");
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.mkdirSync(imitation, { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: root };
    delete env.LLV_GATE_SANDBOX_RECORD;
    const records = JSON.stringify(path.resolve(import.meta.dir, "../../scripts/gateSandboxRecords.ts"));
    const child = spawn(process.execPath, ["-e", `
      import { ownGateSandboxes, recordGateSandbox, retainGateSandbox } from ${records};
      ownGateSandboxes();
      recordGateSandbox(process.argv[1]);
      ${outcome === "retained" ? "retainGateSandbox(process.argv[1]);" : ""}
      console.log("ready");
      process.stdin.resume();
      await new Promise(resolve => process.stdin.once("end", resolve));
    `, directory], { env, stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    const ready = await Promise.race([once(child.stdout!, "data"), once(child, "exit")]);
    expect(String(ready[0]).trim()).toBe("ready");
    const now = Date.now() + 2 * DAY;
    const procRoot = fixtureProcRoot([child]);
    const options = { roots: [{ path: root, via: "" }], procRoot, maxAgeMs: DAY, now: () => now };
    const active = await realSweep(options);
    expect(active.removed).toEqual([]);
    expect(active.held?.find(row => row.path === directory)?.reason).toBe("process_reference");
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    const report = await realSweep(options);
    expect(report.errors).toEqual([]);
    expect(report.removed.map(row => row.path)).toEqual(outcome === "ended" ? [directory] : []);
    expect(report.held?.map(row => [row.path, row.reason]).sort()).toEqual((outcome === "ended" ? [imitation] : [directory, imitation])
      .map(candidate => [candidate, "gate-owner-unverified"]).sort());
    expect(fs.existsSync(directory)).toBe(outcome === "retained");
    expect(fs.existsSync(imitation)).toBeTrue();
  },
);

test.skipIf(process.platform !== "linux")("a gate sandbox whose interrupted removal took its allocation record is finished by the next sweep", async () => {
  const root = tempRoot();
  const directory = path.join(root, "delegatus-local-gate-G7h8I9");
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.writeFileSync(path.join(directory, "payload"), "gate output");
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: root };
  delete env.LLV_GATE_SANDBOX_RECORD;
  const records = JSON.stringify(path.resolve(import.meta.dir, "../../scripts/gateSandboxRecords.ts"));
  // The supervisor dies without its exit cleanup, which leaves an orphan.
  expect(spawnSync(process.execPath, ["-e", `
    import { ownGateSandboxes, recordGateSandbox } from ${records};
    ownGateSandboxes();
    recordGateSandbox(process.argv[1]);
    process.kill(process.pid, "SIGKILL");
  `, directory], { env }).signal).toBe("SIGKILL");
  const record = ".delegatus-gate-allocation.json";
  expect(fs.existsSync(path.join(directory, record))).toBeTrue();
  const options = { roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY, now: () => Date.now() + 2 * DAY };
  const interrupted = await realSweep({ ...options, remove: async (trash, mutationStarted) => {
    mutationStarted(); fs.unlinkSync(path.join(trash, record)); throw new Error("interrupted");
  } });
  expect(interrupted.errors).toHaveLength(1);
  const trashed = () => fs.readdirSync(root).filter(name => name.startsWith(".delegatus-trash-"));
  expect(trashed()).toHaveLength(1);
  // The removal dirtied the directory; it is finished once it has aged again.
  const resumed = await realSweep(options);
  expect(resumed.errors).toEqual([]);
  expect(resumed.trashFinished).toBe(1);
  expect(trashed()).toEqual([]);
  expect(fs.readdirSync(root).filter(name => name.startsWith(".delegatus-sweep-"))).toEqual([]);
});

const userNamespaceMounts = process.platform === "linux" && spawnSync("unshare", ["-Urm", "true"], { stdio: "ignore", timeout: 5_000 }).status === 0;

/** A temp candidate holding `sub/file`, and an empty directory to mount it on. */
function namespaceFixture(name: string) {
  const root = tempRoot(), view = tempRoot(), outside = tempRoot();
  const directory = path.join(root, name);
  fs.mkdirSync(path.join(directory, "sub"), { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const file = path.join(directory, "sub", "file");
  fs.writeFileSync(file, "keep");
  return { root, view, outside, directory, file };
}

/** A process in its own user and mount namespace which sees `source` at `view`.
 * It prints `ready` once it holds what the script describes. */
async function namespaceHolder(source: string, view: string, script: string, input = "") {
  const child = spawn("unshare", ["-Urm", "sh", "-c", `mount --bind "$1" "$2" && ${script}`, "holder", source, view, process.execPath],
    { cwd: "/", env: { NODE_ENV: "test", PATH: process.env.PATH }, stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
  if (input) child.stdin!.write(input);
  const ready = await Promise.race([once(child.stdout!, "data"), once(child, "exit")]);
  expect(String(ready[0]).trim()).toBe("ready");
  return child;
}

function namespaceSweep(fixture: { root: string; directory: string }, extra: Partial<TempSweepOptions>) {
  const now = Date.now() + 2 * DAY;
  return realSweep({ roots: [{ path: fixture.root, via: "" }], maxAgeMs: DAY, now: () => now,
    conversationProtection: () => ({ held: [], ended: new Map([[fixture.directory, now - DAY]]) }), ...extra });
}

async function stop(child: ChildProcess) {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

const waiting = `exec sh -c 'echo ready; exec sleep 60'`;
const NAMESPACE_HOLDERS = {
  cwd: { script: `cd "$2/sub" && ${waiting}` },
  descriptor: { script: `exec 3<"$2/sub/file" && ${waiting}` },
  // The whole temp root mounted elsewhere, as a container volume does it.
  "root-volume": { script: `cd "$2/NAME/sub" && ${waiting}`, wholeRoot: true },
  argument: { script: `exec "$3" -e 'process.stdin.resume(); console.log("ready")' "$2/sub/file"` },
  environment: { script: `CACHE_ROOT="$2/sub" ${waiting}` },
  // The path arrives on stdin, so only the mapping itself names the file.
  mapping: { script: `exec "$3" -e 'process.stdin.once("data", data => { globalThis.mapped = Bun.mmap(String(data).trim()); console.log("ready"); })'`, sendPath: true },
  "hard-linked-file": { script: `exec 3<"$2/sub/file" && ${waiting}`, linked: true },
} satisfies Record<string, { script: string; wholeRoot?: boolean; sendPath?: boolean; linked?: boolean }>;

for (const name of ["agyc-ns", "llv-nsbase"]) {
  test.skipIf(!userNamespaceMounts).each(Object.keys(NAMESPACE_HOLDERS) as (keyof typeof NAMESPACE_HOLDERS)[])(
    `a holder in another mount namespace keeps ${name} through its %s`, async kind => {
      const holder: { script: string; wholeRoot?: boolean; sendPath?: boolean; linked?: boolean } = NAMESPACE_HOLDERS[kind];
      const fixture = namespaceFixture(name);
      if (holder.linked) fs.linkSync(fixture.file, path.join(fixture.outside, "cache"));
      const child = await namespaceHolder(holder.wholeRoot ? fixture.root : fixture.directory, fixture.view,
        holder.script.replace("NAME", name), holder.sendPath ? path.join(fixture.view, "sub", "file") + "\n" : "");
      expect(fs.readlinkSync(`/proc/${child.pid}/ns/mnt`)).not.toBe(fs.readlinkSync("/proc/self/ns/mnt"));
      const procRoot = fixtureProcRoot([child]);
      const held = await namespaceSweep(fixture, { procRoot });
      expect(held.errors).toEqual([]);
      expect(held.removed).toEqual([]);
      expect(held.held?.map(row => [row.path, row.reason])).toEqual([[fixture.directory, "process_reference"]]);
      expect(fs.readFileSync(fixture.file, "utf8")).toBe("keep");
      await stop(child);
      const released = await namespaceSweep(fixture, { procRoot });
      expect(released.errors).toEqual([]);
      expect(released.removed.map(row => row.path)).toEqual([fixture.directory]);
    }, 30_000);

  test.skipIf(!userNamespaceMounts)(`a namespace holder first seen after quarantine restores ${name}`, async () => {
    const fixture = namespaceFixture(name);
    const child = await namespaceHolder(fixture.directory, fixture.view, NAMESPACE_HOLDERS.cwd.script);
    const procRoot = fixtureProcRoot([child]);
    const report = await namespaceSweep(fixture, {
      currentScan: () => fs.existsSync(fixture.directory) ? { ownNamespace: null, processes: [] } : scanProcesses(procRoot),
    });
    expect(report.errors).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(report.held?.map(row => [row.path, row.reason])).toEqual([[fixture.directory, "process_reference"]]);
    expect(fs.readFileSync(fixture.file, "utf8")).toBe("keep");
    expect(fs.readdirSync(fixture.root)).toEqual([name]);
  }, 30_000);

  test.skipIf(!userNamespaceMounts)(`a namespace holder inside the quarantine of ${name} stops its replay`, async () => {
    const fixture = namespaceFixture(name);
    const interrupted = await namespaceSweep(fixture, { scan: { ownNamespace: null, processes: [] },
      remove: async (_trash, mutationStarted) => { mutationStarted(); throw new Error("interrupted"); } });
    expect(interrupted.errors).toHaveLength(1);
    const trash = path.join(fixture.root, fs.readdirSync(fixture.root).find(entry => entry.startsWith(".delegatus-trash-"))!);
    const child = await namespaceHolder(trash, fixture.view, NAMESPACE_HOLDERS.descriptor.script);
    const procRoot = fixtureProcRoot([child]);
    const held = await namespaceSweep(fixture, { procRoot });
    expect(held.errors).toEqual([]);
    expect(held.trashFinished).toBe(0);
    expect(held.held?.map(row => row.reason)).toEqual(["process_reference"]);
    expect(fs.readFileSync(path.join(trash, "sub", "file"), "utf8")).toBe("keep");
    await stop(child);
    const released = await namespaceSweep(fixture, { procRoot });
    expect(released.trashFinished).toBe(1);
    expect(fs.readdirSync(fixture.root)).toEqual([]);
  }, 30_000);
}

test.skipIf(!userNamespaceMounts)("a namespace holder that opened a hard-linked file by its other name does not keep the tree", async () => {
  const fixture = namespaceFixture("llv-shared-cache");
  const cache = path.join(fixture.outside, "cache");
  fs.linkSync(fixture.file, cache);
  const child = await namespaceHolder(fixture.view, fixture.view, `exec 3<'${cache}' && ${waiting}`);
  const report = await namespaceSweep(fixture, { procRoot: fixtureProcRoot([child]) });
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual([fixture.directory]);
  expect(fs.readFileSync(cache, "utf8")).toBe("keep");
}, 30_000);

/** A `/proc` entry whose process sees its own root, without needing a namespace. */
function foreignViewProc(entries: { root?: string; cmdline?: string; descriptor?: string; maps?: string }) {
  const proc = tempRoot(), process_ = path.join(proc, "10");
  fs.mkdirSync(path.join(process_, "ns"), { recursive: true });
  fs.mkdirSync(path.join(process_, "fd"));
  fs.symlinkSync("mnt:[2]", path.join(process_, "ns", "mnt"));
  if (entries.root) fs.symlinkSync(entries.root, path.join(process_, "root"));
  fs.writeFileSync(path.join(process_, "cmdline"), entries.cmdline ?? "");
  if (entries.descriptor) fs.symlinkSync(entries.descriptor, path.join(process_, "fd", "3"));
  if (entries.maps) fs.writeFileSync(path.join(process_, "maps"), entries.maps);
  return proc;
}

test.skipIf(process.platform !== "linux").each(["argument", "mapping"] as const)(
  "a %s which only identifies the tree under the process's own root keeps it", async kind => {
    const fixture = namespaceFixture("llv-foreign-view");
    const ownRoot = tempRoot(), spelled = `/delegatus-fixture-view-${path.basename(fixture.root)}`;
    fs.symlinkSync(fixture.directory, path.join(ownRoot, spelled));
    const stat = fs.statSync(fixture.file, { bigint: true });
    const device = Number(stat.dev);
    const columns = `${(Math.floor(device / 256) % 4096).toString(16)}:${(device % 256 + Math.floor(device / 1_048_576) * 256).toString(16)} ${stat.ino}`;
    const procRoot = foreignViewProc(kind === "argument" ? { root: ownRoot, cmdline: `tool\0${spelled}/sub/file\0` }
      : { maps: `7f0000000000-7f0000001000 r--p 00000000 ${columns} ${spelled}/sub/file\n` });
    const report = await namespaceSweep(fixture, { procRoot });
    expect(report.errors).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(report.held?.map(row => [row.path, row.reason])).toEqual([[fixture.directory, "process_reference"]]);
  },
);

test.skipIf(process.platform !== "linux")("a descriptor on the other name of a hard-linked file does not keep the tree", async () => {
  const fixture = namespaceFixture("llv-shared-link");
  const cache = path.join(fixture.outside, "cache");
  fs.linkSync(fixture.file, cache);
  const report = await namespaceSweep(fixture, { procRoot: foreignViewProc({ descriptor: cache }) });
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual([fixture.directory]);
});

test.skipIf(process.platform !== "linux")("a mapped file's maps columns give the identity stat reports", () => {
  // btrfs reports a per-subvolume device to stat; the path walk covers it.
  const file = path.join(tempRoot(), "mapped");
  fs.writeFileSync(file, Buffer.alloc(8192, 1));
  if (fs.statfsSync(file).type === 0x9123683e) return;
  const mapped = Bun.mmap(file);
  const stat = fs.statSync(file, { bigint: true });
  const line = fs.readFileSync("/proc/self/maps", "utf8").split("\n").find(entry => entry.endsWith(file));
  expect(mapped.length).toBe(8192);
  expect(mappedFileIdentity(line!)).toBe(`${stat.dev}:${stat.ino}`);
  expect(mappedFileIdentity("7f0000000000-7f0000001000 rw-p 00000000 00:00 0 ")).toBeNull();
});

test.each(["measurement", "quarantine"] as const)("a flag value naming a stale owned tree during %s keeps it", async when => {
  const { root, directory, options } = boundedFixture();
  const flagged: ProcessScan = { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, paths: [],
    references: ["tool", `--data-dir=${directory}`] }] };
  let reads = 0;
  const report = await sweepStaleTempDirs({ ...options, currentScan: () => {
    const quarantined = fs.readdirSync(root).some(name => name.startsWith(".delegatus-trash-"));
    return (when === "quarantine" ? quarantined : ++reads > 1) ? flagged : noProcesses;
  } });
  expect(report.removed).toEqual([]);
  expect(report.held?.map(row => [row.path, row.reason])).toEqual([[directory, "process_reference"]]);
  expect(fs.existsSync(directory)).toBeTrue();
});

test("the threshold defaults to 24 h, reads hours from the environment, and 0 turns the sweep off", () => {
  expect(tempSweepMaxAgeMs({})).toBe(DAY);
  expect(tempSweepMaxAgeMs({ LLV_TEMP_SWEEP_MAX_AGE_HOURS: " " })).toBe(DAY);
  expect(tempSweepMaxAgeMs({ LLV_TEMP_SWEEP_MAX_AGE_HOURS: "6" })).toBe(DAY);
  expect(tempSweepMaxAgeMs({ LLV_TEMP_SWEEP_MAX_AGE_HOURS: "0" })).toBeNull();
  expect(tempSweepMaxAgeMs({ LLV_TEMP_SWEEP_MAX_AGE_HOURS: "soon" })).toBe(DAY);
});

test.each([".artifacts/report.bin", "test-results/prototype.png", "nested/report.BMP"])("legacy cleanup retains %s without a verified evidence backup", async relative => {
  const root = tempRoot(), directory = aged(root, "llv-stage-capture", 2 * DAY);
  const capture = path.join(directory, relative);
  fs.mkdirSync(path.dirname(capture), { recursive: true }); fs.writeFileSync(capture, "capture bytes");
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] },
    now: () => Date.parse("2030-01-01T00:00:00Z"), maxAgeMs: DAY });
  expect(report.removed).toEqual([]);
  expect(report.held).toContainEqual(expect.objectContaining({ path: directory, reason: "evidence" }));
  expect(fs.readFileSync(capture, "utf8")).toBe("capture bytes");
});

test.each(["checkout", "bare"])("an owned stale temp tree preserves a %s repository inside dependencies", async kind => {
  const root = tempRoot();
  const directory = aged(root, "llv-private-dependencies", 2 * DAY);
  const repository = path.join(directory, "node_modules/pkg");
  if (kind === "checkout") {
    fs.mkdirSync(path.join(repository, ".git"));
    fs.writeFileSync(path.join(repository, ".git/HEAD"), "ref: refs/heads/private\n");
  } else {
    fs.mkdirSync(path.join(repository, "objects"));
    fs.writeFileSync(path.join(repository, "HEAD"), "ref: refs/heads/private\n");
  }
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY });
  expect(report.removed).toHaveLength(0);
  expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "git-checkout" })]);
  expect(fs.readFileSync(path.join(repository, "index.js"), "utf8")).toBe("x".repeat(8192));
});

/** These fixtures own the listed processes. Their real proc entries exercise
 * cwd, descriptors, maps and environment without walking unrelated host jobs. */
function fixtureProcRoot(children: readonly { pid?: number }[]): string | undefined {
  if (!fs.existsSync("/proc/self/ns/mnt")) return undefined;
  const proc = tempRoot();
  fs.symlinkSync("/proc/self", path.join(proc, "self"));
  for (const { pid } of children) {
    if (!pid) throw new Error("fixture process did not start");
    fs.symlinkSync("/proc/" + pid, path.join(proc, String(pid)));
  }
  return proc;
}

test("a sweep removes old owned directories and keeps young, foreign, shared, in-use and worktree ones", async () => {
  const root = tempRoot();
  const outside = tempRoot();
  const old = aged(root, "llv-test-run-old", 2 * DAY);
  const legacy = aged(root, "pending-producer-old", 3 * DAY);
  const young = aged(root, "llv-registry-young", 2 * HOUR);
  const foreign = aged(root, "rv2191-export", 5 * DAY);
  const shared = aged(root, "llv-spawn-sandbox", 5 * DAY);
  const cwdHeld = aged(root, "llv-cwd-held", 2 * DAY);
  const fdHeld = aged(root, "llv-fd-held", 2 * DAY);
  const envHeld = aged(root, "llv-stage-env-held", 2 * DAY);
  const worktree = aged(root, "llv-worktree", 2 * DAY);
  const linkTarget = aged(outside, "llv-link-target", 2 * DAY);
  fs.symlinkSync(linkTarget, path.join(root, "llv-link"));
  fs.writeFileSync(path.join(root, "llv-plain-file"), "not a directory");
  fs.utimesSync(root, new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));

  /* Three idle holders: one sits in a directory, one keeps a file open, one
     only carries its scratch directory in TMPDIR, the way a stage agent whose
     shell is between commands does. */
  const cwdOwner = await started(spawn("sleep", ["30"], { cwd: cwdHeld, stdio: "ignore" }));
  const fileOwner = await started(spawn("sh", ["-c", "exec 3<\"$1\"; exec sleep 30", "sh", path.join(fdHeld, "file.txt")], { stdio: "ignore" }));
  const environmentOwner = await started(spawn("sleep", ["30"], { env: { NODE_ENV: "test", PATH: process.env.PATH, TMPDIR: path.join(envHeld, "tmp") }, stdio: "ignore" }));

  const report = await sweepStaleTempDirs({
    maxAgeMs: DAY,
    roots: [{ path: root, via: "" }],
    worktrees: [worktree],
    procRoot: fixtureProcRoot([cwdOwner, fileOwner, environmentOwner]),
  });

  expect(report.removed.map((removal) => path.basename(removal.path)).sort()).toEqual(["llv-test-run-old", "pending-producer-old"]);
  expect(report.removed.every((removal) => removal.bytes > 0 && removal.ageHours !== null && removal.ageHours >= 48)).toBeTrue();
  expect(report.removedBytes).toBe(report.removed.reduce((sum, removal) => sum + removal.bytes, 0));
  expect(fs.existsSync(old)).toBeFalse();
  expect(fs.existsSync(legacy)).toBeFalse();
  for (const kept of [young, foreign, shared, cwdHeld, fdHeld, envHeld, worktree, linkTarget, path.join(root, "llv-link"), path.join(root, "llv-plain-file")]) {
    expect(fs.existsSync(kept)).toBeTrue();
  }
  expect(report.kept).toEqual({ young: 1, inUse: 3, worktree: 1, deferred: 0, ledger: 0 });
  expect(report.errors).toEqual([]);
});

test("a directory that is old but had a new entry written into it is still young", async () => {
  const root = tempRoot();
  const directory = aged(root, "llv-stage-busy", 3 * DAY);
  fs.writeFileSync(path.join(directory, "fresh.log"), "written just now");
  const when = new Date(Date.now() - 3 * DAY);
  fs.utimesSync(directory, when, when);
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] } });
  expect(report.removed).toEqual([]);
  expect(report.kept.young).toBe(1);
});

test.each(["young", "inUse", "deferred"] as const)("temp summaries measure %s holds once across root aliases", async reason => {
  const root = tempRoot();
  const directory = aged(root, "llv-accounted-hold", reason === "young" ? 2 * HOUR : 2 * DAY);
  const payload = path.join(directory, "file.txt");
  fs.writeFileSync(payload, Buffer.alloc(256 * 1024, 1));
  const when = new Date(Date.now() - (reason === "young" ? 2 * HOUR : 2 * DAY));
  fs.utimesSync(payload, when, when);
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }, { path: root, via: "" }],
    scan: { ownNamespace: null, processes: reason === "inUse" ? [{ pid: 1, namespace: null, stamped: true, paths: [directory] }] : [] },
    maxRemovals: reason === "deferred" ? 0 : undefined });
  expect(report.kept[reason]).toBe(1);
  expect(report.removed).toEqual([]);
  expect(tempSweepStatus(report)).toHaveProperty(`keptBytes.${reason}`, expect.any(Number));
  expect(tempSweepStatus(report)?.keptBytes?.[reason]).toBeGreaterThanOrEqual(fs.statSync(payload).blocks * 512);
  const single = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }],
    scan: { ownNamespace: null, processes: reason === "inUse" ? [{ pid: 1, namespace: null, stamped: true, paths: [directory] }] : [] },
    maxRemovals: reason === "deferred" ? 0 : undefined });
  expect(tempSweepStatus(report)).toHaveProperty("keptBytes", tempSweepStatus(single)?.keptBytes);
  expect(fs.readFileSync(payload)).toEqual(Buffer.alloc(256 * 1024, 1));
});

test("young nested temp allocations belong to their retention reason", async () => {
  const root = tempRoot();
  const parent = aged(root, "llv-outer-export", 3 * DAY);
  const jobs = path.join(parent, "jobs");
  fs.mkdirSync(jobs);
  const child = aged(jobs, "llv-inner-export", 2 * HOUR);
  const payload = path.join(child, "file.txt");
  fs.writeFileSync(payload, Buffer.alloc(256 * 1024, 1));
  fs.writeFileSync(path.join(parent, ".git"), "gitdir: retained metadata");
  const old = new Date(Date.now() - 3 * DAY);
  for (const entry of [jobs, path.join(parent, ".git"), parent]) fs.utimesSync(entry, old, old);
  const options = { scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY };
  const single = await sweepStaleTempDirs({ ...options, roots: [{ path: root, via: "" }] });
  const report = await sweepStaleTempDirs({ ...options, roots: [{ path: root, via: "" }, { path: jobs, via: "" }, { path: root, via: "" }] });
  expect(report.kept).toEqual({ young: 1, inUse: 0, worktree: 1, deferred: 0, ledger: 0 });
  expect(report.keptBytes?.young).toBeGreaterThanOrEqual(fs.statSync(payload).blocks * 512);
  expect(report.keptBytes?.worktree).toBeGreaterThan(0);
  expect(Object.values(report.keptBytes!).reduce((sum, bytes) => sum + bytes, 0)).toBe(single.keptBytes!.worktree);
  expect(report.held?.[0]?.bytes).toBe(report.keptBytes?.worktree);
  expect(fs.readFileSync(payload)).toEqual(Buffer.alloc(256 * 1024, 1));
});

test("a sweep stops at its removal budget and a directory another user owns is never a candidate", async () => {
  const root = tempRoot();
  for (const name of ["llv-a", "llv-b", "llv-c"]) aged(root, name, 2 * DAY);
  const scan: ProcessScan = { ownNamespace: null, processes: [] };
  const bounded = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }], scan, maxRemovals: 2 });
  expect(bounded.removed).toHaveLength(2);
  expect(bounded.kept.deferred).toBe(1);

  const foreignOwner = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }], scan, uid: (process.getuid?.() ?? 0) + 1 });
  expect(foreignOwner.removed).toEqual([]);
  expect(fs.readdirSync(root)).toHaveLength(1);
});

test("a root read through another namespace is skipped once that namespace is no longer the one recorded", async () => {
  const root = tempRoot();
  const directory = aged(root, "llv-registry-old", 2 * DAY);
  const report = await sweepStaleTempDirs({
    maxAgeMs: DAY,
    roots: [{ path: root, via: "", anchor: { pid: process.pid, namespace: "mnt:[0]" } }],
    scan: { ownNamespace: null, processes: [] },
  });
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(directory)).toBeTrue();
  expect(report.errors[0]).toContain("namespace");
});

test.skipIf(process.platform === "win32")("root discovery agrees with a full scan and only reads foreign mount stamps", () => {
  const proc = tempRoot();
  const mount = (name: string, namespace: string) => {
    fs.mkdirSync(path.join(proc, name, "ns"), { recursive: true });
    fs.symlinkSync(namespace, path.join(proc, name, "ns", "mnt"));
  };
  mount("self", "mnt:[1]");
  for (const [pid, namespace, env] of [
    ["10", "mnt:[1]", "tag"], ["20", "mnt:[2]", "near"], ["21", "mnt:[2]", "tag"],
    ["22", "mnt:[2]", "tag"], ["30", "mnt:[3]", "missing"],
  ] as const) {
    mount(pid, namespace);
    if (env !== "missing") fs.writeFileSync(path.join(proc, pid, "environ"),
      env === "tag" ? "PATH=/bin\0" + STRUCTURED_HOST_STAMP_ENV + "=yes\0" : "X" + STRUCTURED_HOST_STAMP_ENV + "=yes\0");
  }
  const roots = [path.join(proc, "temp")];
  const full = sweepRoots(scanProcesses(proc), roots, proc);
  const read = spyOn(fs, "readFileSync"), dirs = spyOn(fs, "readdirSync");
  try {
    expect(discoverSweepRoots(roots, proc)).toEqual(full);
    expect(full).toHaveLength(3);
    expect(full[1]?.anchor?.namespace).toBe("mnt:[2]");
    expect([21, 22]).toContain(full[1]!.anchor!.pid);
    expect(full[2]?.anchor).toEqual(full[1]?.anchor);
    expect(read.mock.calls.every(args => String(args[0]).endsWith("/environ"))).toBe(true);
    expect(read.mock.calls.some(args => String(args[0]) === path.join(proc, "10/environ"))).toBe(false);
    expect(dirs.mock.calls.map(args => String(args[0]))).toEqual([proc]);
  } finally { dirs.mockRestore(); read.mockRestore(); }
});

test("the host temp roots are read through an agent process in another mount namespace, once per namespace", () => {
  const scan: ProcessScan = {
    ownNamespace: "mnt:[1]",
    processes: [
      { pid: 10, namespace: "mnt:[1]", stamped: true, paths: [] },
      { pid: 20, namespace: "mnt:[2]", stamped: true, paths: [] },
      { pid: 21, namespace: "mnt:[2]", stamped: true, paths: [] },
      { pid: 30, namespace: "mnt:[3]", stamped: false, paths: [] },
    ],
  };
  expect(sweepRoots(scan, ["/tmp", "/state/scratch"], "/proc")).toEqual([
    { path: "/tmp", via: "" },
    { path: "/state/scratch", via: "" },
    { path: "/tmp", via: "/proc/20/root", anchor: { pid: 20, namespace: "mnt:[2]" } },
    { path: "/var/tmp", via: "/proc/20/root", anchor: { pid: 20, namespace: "mnt:[2]" } },
  ]);
});

test("a temp root mounted read-only is left out, while the host's is still read through an agent", async () => {
  const writable = tempRoot();
  const readOnly = tempRoot();
  const stale = path.join(readOnly, "llv-test-run-ro");
  fs.mkdirSync(stale);
  const old = (Date.now() - 2 * DAY) / 1000;
  fs.utimesSync(stale, old, old);
  const erofs = (root: string) => {
    if (root === readOnly) throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
  };
  const own = writableRoots([writable, readOnly], erofs);
  expect(own).toEqual([writable]);
  const scan: ProcessScan = { ownNamespace: "mnt:[1]", processes: [{ pid: 20, namespace: "mnt:[2]", stamped: true, paths: [] }] };
  expect(sweepRoots(scan, own, "/proc")).toEqual([
    { path: writable, via: "" },
    { path: "/tmp", via: "/proc/20/root", anchor: { pid: 20, namespace: "mnt:[2]" } },
    { path: "/var/tmp", via: "/proc/20/root", anchor: { pid: 20, namespace: "mnt:[2]" } },
  ]);
  /* The sweep over the roots kept never visits the read-only one. */
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: writable, via: "" }], scan: { ownNamespace: null, processes: [] }, worktrees: [] });
  expect(report.errors).toEqual([]);
  expect(fs.existsSync(stale)).toBeTrue();

  /* The default check reads the real permission bits (root ignores them). */
  if (process.getuid?.() !== 0) {
    fs.chmodSync(readOnly, 0o555);
    try {
      expect(writableRoots([writable, readOnly])).toEqual([writable]);
    } finally {
      fs.chmodSync(readOnly, 0o755);
    }
  }
});

test("the process scan sees this process's namespace, working directory, TMPDIR and HOME", async () => {
  const held = tempRoot();
  const child = await started(spawn("sleep", ["30"], { cwd: held, env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: path.join(held, "home"), TMPDIR: path.join(held, "tmp"), LLV_STRUCTURED_HOST: "stamp" }, stdio: "ignore" }));
  const scan = scanProcesses();
  if (!fs.existsSync("/proc/self/ns/mnt")) return;
  expect(scan.ownNamespace).toStartWith("mnt:");
  const seen = scan.processes.find((entry) => entry.pid === child.pid);
  expect(seen?.stamped).toBeTrue();
  expect(seen?.paths).toContain(held);
  expect(seen?.paths).toContain(path.join(held, "tmp"));
  expect(seen?.paths).toContain(path.join(held, "home"));
});

test.each(["claimed", "nested"])("a %s temp root set after process startup stays held beyond the age threshold", async kind => {
  if (process.platform !== "linux") return;
  const root = tempRoot();
  const marker = path.join(root, "ready.json");
  const modulePath = path.join(import.meta.dir, "tempDirs.ts");
  const owner = await started(spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const { claimProcessTempRoot, nestProcessTempUnder } = await import(${JSON.stringify(modulePath)});
    process.env.TMPDIR = ${JSON.stringify(root)};
    const held = ${JSON.stringify(kind)} === "claimed" ? claimProcessTempRoot("llv-late-temp-").root : (() => {
      const directory = fs.mkdtempSync(${JSON.stringify(path.join(root, "llv-late-temp-"))});
      nestProcessTempUnder(directory);
      return directory;
    })();
    fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(held));
    setInterval(() => {}, 1000);
  `], { env: { ...process.env }, stdio: "ignore" }));
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await Bun.sleep(20);
  expect(fs.existsSync(marker)).toBeTrue();
  const directory = JSON.parse(fs.readFileSync(marker, "utf8")) as string;
  const old = new Date(Date.now() - 3 * DAY);
  for (const entry of [...fs.readdirSync(directory).map(name => path.join(directory, name)), directory]) fs.utimesSync(entry, old, old);
  const procRoot = fixtureProcRoot([owner]);
  const report = await sweepStaleTempDirs({ procRoot, roots: [{ path: root, via: "" }], maxAgeMs: DAY });
  expect(report.removed).toEqual([]);
  expect(report.kept.inUse).toBe(1);
  expect(fs.existsSync(directory)).toBeTrue();
  await new Promise<void>(resolve => {
    owner.once("exit", () => resolve());
    owner.kill("SIGKILL");
  });
  const settled = await sweepStaleTempDirs({ procRoot, roots: [{ path: root, via: "" }], maxAgeMs: DAY });
  expect(settled.removed.map(entry => entry.path)).toEqual([directory]);
});

test("a sweep is recorded as its report and one journal line per removed directory", () => {
  const state = tempRoot();
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = state;
  try {
    recordTempSweep({
      at: "2026-09-25T00:00:00.000Z",
      maxAgeHours: 24,
      roots: ["/var/tmp"],
      removed: [{ path: "/var/tmp/llv-test-run-a", via: "", bytes: 4096, ageHours: 30 }],
      removedBytes: 4096,
      kept: { young: 0, inUse: 0, worktree: 0, deferred: 0 },
      errors: [],
    });
    expect(JSON.parse(fs.readFileSync(path.join(state, "temp-sweep-report.json"), "utf8")).removedBytes).toBe(4096);
    expect(tempSweepStatus()).toMatchObject({ removed: 1, removedBytes: 4096, heldCounts: {}, heldBytes: {} });
    const journal = fs.readFileSync(path.join(state, "temp-sweep-journal.ndjson"), "utf8").trim().split("\n");
    expect(journal.map((line) => JSON.parse(line).path)).toEqual(["/var/tmp/llv-test-run-a"]);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
  }
});

test("the resources temp summary names Git and inspection holds with bytes and no paths", () => {
  const state = tempRoot();
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = state;
  try {
    expect(tempSweepStatus()).toBeNull();
    recordTempSweep({
      at: "2026-10-06T10:00:00Z", maxAgeHours: 24, roots: ["/var/tmp"], removed: [], removedBytes: 0,
      kept: { young: 0, inUse: 0, worktree: 3, deferred: 0 }, errors: [],
      held: [
        { path: "/var/tmp/llv-repo", via: "", reason: "git-checkout", bytes: 4096 },
        { path: "/var/tmp/llv-repo-other", via: "/proc/42/root", reason: "git-checkout", bytes: 8192 },
        { path: "/var/tmp/llv-private", via: "", reason: "unreadable-tree", bytes: 1024 },
      ],
    });
    const summary = tempSweepStatus();
    expect(summary).toMatchObject({
      heldCounts: { "git-checkout": 2, "unreadable-tree": 1 },
      heldBytes: { "git-checkout": 12288, "unreadable-tree": 1024 },
    });
    expect(summary?.summary).toContain("held 3 for Git preservation or tree inspection");
    expect(JSON.stringify(summary)).not.toContain("/var/tmp");
    expect(JSON.stringify(summary)).not.toContain("/proc");
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
  }
});

test("the sweep clock starts once, waits for boot, and re-arms only after a sweep finishes", async () => {
  const scheduled: { callback: () => void; delayMs: number }[] = [];
  const schedule = (callback: () => void, delayMs: number) => {
    scheduled.push({ callback, delayMs });
    return setTimeout(() => {}, 0);
  };
  let sweeps = 0;
  let finish: () => void = () => {};
  const sweep = () => { sweeps += 1; return new Promise<void>((resolve) => { finish = resolve; }); };
  startTempSweep({ schedule, sweep, firstDelayMs: 300_000, intervalMs: HOUR });
  startTempSweep({ schedule, sweep, firstDelayMs: 300_000, intervalMs: HOUR });
  expect(scheduled.map((entry) => entry.delayMs)).toEqual([300_000]);
  scheduled[0]!.callback();
  expect(sweeps).toBe(1);
  expect(scheduled).toHaveLength(1);
  finish();
  await Bun.sleep(0);
  expect(scheduled.map((entry) => entry.delayMs)).toEqual([300_000, HOUR]);
});

test("stage releases coalesce and a release during cleanup gets the next pass", async () => {
  stopTempSweep();
  const worker = await import("./pipelines/worktreeSweepWorker");
  const mode = process.env.LLV_TEMP_SWEEP;
  process.env.LLV_TEMP_SWEEP = "on";
  const first = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  const run = spyOn(worker, "runAttemptTempSweepOffThread").mockImplementationOnce(async () => {
    first.resolve();
    await finish.promise;
    return null;
  }).mockImplementation(async () => { second.resolve(); return null; });
  try {
    startTempSweep();
    requestAttemptTempSweep();
    requestAttemptTempSweep();
    await first.promise;
    requestAttemptTempSweep();
    requestAttemptTempSweep();
    expect(run).toHaveBeenCalledTimes(1);
    finish.resolve();
    await second.promise;
    stopTempSweep();
    requestAttemptTempSweep();
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    finish.resolve();
    stopTempSweep();
    run.mockRestore();
    if (mode === undefined) delete process.env.LLV_TEMP_SWEEP; else process.env.LLV_TEMP_SWEEP = mode;
  }
});

test("the real minute scheduler logs the attempt failure message and command cause", async () => {
  stopTempSweep();
  const worker = await import("./pipelines/worktreeSweepWorker");
  const failure = Object.assign(new Error("attempt temp tick exceeded 60000 ms"), {
    cause: Object.assign(new Error("find checkout failed"), { signal: "SIGTERM", killed: true }),
  });
  const run = spyOn(worker, "runAttemptTempSweepOffThread").mockRejectedValue(failure);
  let maintenanceDone: () => void = () => {};
  const maintenanceCalled = new Promise<void>(resolve => { maintenanceDone = resolve; });
  const maintenance = spyOn(worker, "runTemporaryDataMaintenanceOffThread").mockImplementation(async () => {
    maintenanceDone(); return { checked: 0, removed: 0 };
  });
  const priorMode = process.env.LLV_TEMP_SWEEP;
  process.env.LLV_TEMP_SWEEP = "on";
  const original = globalThis.setTimeout;
  let callback: (() => void) | undefined;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay?: number) => {
    if (delay === 60000) { callback = fn; return original(() => {}, 3600000); }
    return original(fn, delay);
  }) as typeof setTimeout);
  let resolveLog: (line: string) => void = () => {};
  const logged = new Promise<string>(resolve => { resolveLog = resolve; });
  const log = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (args[0] === "[attempt temp] tick failed") resolveLog(args.map(String).join(" "));
  });
  try {
    startTempSweep();
    expect(callback).toBeDefined(); callback!();
    const line = await logged;
    expect(line).toContain("attempt temp tick exceeded 60000 ms");
    expect(line).toContain("find checkout failed");
    expect(line).toContain("signal=SIGTERM");
    await maintenanceCalled;
  } finally {
    stopTempSweep(); timers.mockRestore(); log.mockRestore(); run.mockRestore(); maintenance.mockRestore();
    if (priorMode === undefined) delete process.env.LLV_TEMP_SWEEP; else process.env.LLV_TEMP_SWEEP = priorMode;
  }
});

test.each(["merge-batch", "review-export", "attribution"])("a %s checkout inside an owned temp root stays for Git preservation checks", async role => {
  const root = tempRoot();
  const directory = aged(root, "llv-stage-role", 3 * DAY);
  const checkout = path.join(directory, role, "checkout");
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(checkout, ".git"), "gitdir: fixture repository metadata");
  fs.writeFileSync(path.join(checkout, "local-work.txt"), "unpublished work");
  const when = new Date(Date.now() - 3 * DAY);
  fs.utimesSync(path.join(directory, role), when, when); fs.utimesSync(directory, when, when);
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, worktrees: [], maxAgeMs: DAY });
  expect(report.removed).toHaveLength(0);
  expect(report.kept.worktree).toBe(1);
  expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "git-checkout", bytes: expect.any(Number) })]);
  expect(fs.readFileSync(path.join(checkout, "local-work.txt"), "utf8")).toBe("unpublished work");
});

test.each(["container", "inside-checkout", "aliased-container"])("a protected pipeline attributes %s temp allocations once", async layout => {
  const root = tempRoot();
  const container = aged(root, "llv-review-export", 3 * DAY);
  const checkout = path.join(container, "checkout");
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, "source.txt"), Buffer.alloc(262144, 1));
  const log = path.join(container, "role.log");
  fs.writeFileSync(log, Buffer.alloc(262144, 2));
  let temp = root;
  if (layout === "inside-checkout") {
    temp = path.join(checkout, "scratch");
    fs.mkdirSync(temp);
    aged(temp, "llv-review-export", 3 * DAY);
  }
  const old = new Date(Date.now() - 3 * DAY);
  for (const entry of [path.join(checkout, "source.txt"), checkout, log, container]) fs.utimesSync(entry, old, old);
  const owned = layout === "aliased-container" ? path.join(root, "checkout-alias") : checkout;
  if (owned !== checkout) fs.symlinkSync(checkout, owned, "dir");
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: temp, via: "" }],
    scan: { ownNamespace: null, processes: [] }, worktrees: [owned], accountedWorktrees: [owned] });
  const status = tempSweepStatus(report)!;
  expect(report.removed).toEqual([]);
  expect(report.held).toHaveLength(1);
  const bytes = Object.values(status.heldBytes).reduce((sum, value) => sum + value, 0);
  if (layout !== "inside-checkout") {
    expect(bytes).toBeGreaterThanOrEqual(fs.statSync(log).blocks * 512);
    expect(bytes).toBeLessThan(fs.statSync(path.join(checkout, "source.txt")).blocks * 512 + fs.statSync(log).blocks * 512);
  } else expect(bytes).toBe(0);
  expect(fs.existsSync(log)).toBeTrue();
  expect(fs.existsSync(path.join(checkout, "source.txt"))).toBeTrue();
});

test.each(["process", "process-alias", "pipeline", "activity", "parent-redirect", "replacement"])("temp cleanup retains %s acquired during measurement", async change => {
  const root = tempRoot();
  const external = tempRoot();
  const directory = aged(root, "llv-late-owner", 3 * DAY);
  const scan: ProcessScan = { ownNamespace: null, processes: [] };
  let worktrees: string[] = [];
  const original = fs.promises.opendir;
  let injected = false;
  const read = spyOn(fs.promises, "opendir").mockImplementation((async (...args: Parameters<typeof fs.promises.opendir>) => {
    const entries = await original(...args);
    if (String(args[0]) === directory && !injected) {
      injected = true;
      if (change === "process") scan.processes.push({ pid: 456789, namespace: null, stamped: true, paths: [path.join(directory, "file.txt")] });
      else if (change === "process-alias") {
        const alias = path.join(external, "active-alias");
        fs.symlinkSync(directory, alias, "dir");
        scan.processes.push({ pid: 456789, namespace: null, stamped: true, paths: [path.join(alias, "pending")] });
      }
      else if (change === "pipeline") worktrees = [directory];
      else if (change === "activity") fs.writeFileSync(path.join(directory, "new.txt"), "new output");
      else if (change === "parent-redirect") {
        fs.renameSync(root, path.join(external, "original"));
        const target = aged(external, "llv-late-owner", 3 * DAY);
        fs.writeFileSync(path.join(target, "file.txt"), "external evidence");
        const old = new Date(Date.now() - 3 * DAY);
        fs.utimesSync(path.join(target, "file.txt"), old, old);
        fs.symlinkSync(external, root, "dir");
      } else {
        fs.renameSync(directory, path.join(external, "original"));
        aged(root, "llv-late-owner", 3 * DAY);
      }
    }
    return entries;
  }) as typeof fs.promises.opendir);
  try {
    const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan, currentWorktrees: () => worktrees, maxAgeMs: DAY });
    expect(injected).toBeTrue();
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(path.join(directory, "file.txt"))).toBeTrue();
    if (change === "process" || change === "process-alias") expect(report.kept.inUse).toBe(1);
    if (change === "pipeline") expect(report.kept.worktree).toBe(1);
    if (change === "activity") {
      expect(report.kept.young).toBe(1);
      expect(fs.readFileSync(path.join(directory, "new.txt"), "utf8")).toBe("new output");
    }
    if (change === "parent-redirect") expect(fs.readFileSync(path.join(directory, "file.txt"), "utf8")).toBe("external evidence");
  } finally { read.mockRestore(); }
});

test.skipIf(process.platform !== "linux").each(["cwd", "file"])("production temp cleanup refreshes a real late %s holder", async holder => {
  const root = tempRoot();
  const directory = aged(root, "llv-late-live", 3 * DAY);
  const original = fs.promises.opendir;
  let injected = false;
  const read = spyOn(fs.promises, "opendir").mockImplementation((async (...args: Parameters<typeof fs.promises.opendir>) => {
    const result = await original(...args);
    if (String(args[0]) === directory && !injected) {
      injected = true;
      if (holder === "cwd") await started(spawn("sleep", ["60"], { cwd: directory }));
      else await started(spawn("sh", ["-c", 'exec 3<"$1"; exec sleep 60', "fixture", path.join(directory, "file.txt")], { cwd: root }));
    }
    return result;
  }) as typeof fs.promises.opendir);
  try {
    const report = (await runTempSweep({ NODE_ENV: "test", LLV_TEMP_SWEEP_MAX_AGE_HOURS: "24" }, { roots: [{ path: root, via: "" }], now: () => Date.now() + 2 * DAY }))!;
    expect(injected).toBeTrue();
    expect(report.removed).toEqual([]);
    expect(report.kept.inUse).toBe(1);
    expect(fs.readFileSync(path.join(directory, "file.txt"), "utf8")).toBe("export");
  } finally { read.mockRestore(); }
});

for (const recycled of [false, true]) test.skipIf(process.platform !== "linux")(`production temp cleanup discovers an idle host and holds a recycled view ${recycled}`, async () => {
  const root = tempRoot(), canonical = path.join(root, "container"), host = path.join(root, "host");
  fs.mkdirSync(canonical);
  const actualRoot = host + canonical;
  fs.mkdirSync(actualRoot, { recursive: true });
  const stale = aged(actualRoot, "llv-idle-output", 3 * DAY);
  const checkout = aged(actualRoot, "llv-idle-export", 3 * DAY);
  fs.mkdirSync(path.join(checkout, ".git"));
  fs.writeFileSync(path.join(checkout, ".git/HEAD"), "ref: refs/heads/main\n");
  const shared = path.join(actualRoot, "llv-spawn-sandbox");
  fs.mkdirSync(shared); fs.writeFileSync(path.join(shared, "config"), "shared state");
  const old = new Date(Date.now() - 3 * DAY);
  for (const entry of [path.join(checkout, ".git/HEAD"), path.join(checkout, ".git"), checkout, path.join(shared, "config"), shared]) fs.utimesSync(entry, old, old);
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  let namespace = "mnt:[12345]", changed = false;
  const readlink = fs.readlinkSync;
  const patches: { mockRestore(): void }[] = [spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
    String(file) === "/proc/1/ns/mnt" ? namespace : Reflect.apply(readlink, fs, [file, ...args])) as typeof readlink)];
  const map = (file: fs.PathLike) => typeof file === "string" && (file === "/proc/1/root" || file.startsWith("/proc/1/root/"))
    ? host + file.slice("/proc/1/root".length) : file;
  for (const method of ["statSync", "lstatSync", "realpathSync", "readdirSync", "readFileSync", "existsSync", "rmSync", "openSync", "unlinkSync", "mkdirSync"] as const) {
    const original = fs[method];
    patches.push(spyOn(fs, method).mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
      Reflect.apply(original, fs, [map(file), ...args])) as typeof original));
  }
  const rename = fs.renameSync;
  patches.push(spyOn(fs, "renameSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => rename(map(from), map(to))) as typeof rename));
  for (const method of ["stat", "readdir", "opendir", "lstat", "rm"] as const) {
    const original = fs.promises[method];
    patches.push(spyOn(fs.promises, method).mockImplementation((async (file: fs.PathLike, ...args: unknown[]) => {
      const result = await Reflect.apply(original, fs.promises, [map(file), ...args]);
      if (recycled && method === "opendir" && String(map(file)) === stale && !changed) { changed = true; namespace = "mnt:[67890]"; }
      return result;
    }) as typeof original));
  }
  // The owned child sees real paths, so translate this simulated host alias
  // at the removal boundary just as the fixture translates its filesystem.
  const nativeRemoval = attemptRemoval.removeTreeWithinAttemptBudget;
  patches.push(spyOn(attemptRemoval, "removeTreeWithinAttemptBudget").mockImplementation((file, started) =>
    nativeRemoval(String(map(file)), started)));
  try {
    const report = (await runTempSweep({ NODE_ENV: "test", LLV_DOCKER_NSENTER_SHIMS: "1", LLV_TEMP_SWEEP_MAX_AGE_HOURS: "24" },
      { roots: [{ path: canonical, via: "" }], now: () => Date.now() + 2 * DAY, mountPoints: () => [], scan: { ownNamespace: "mnt:[container]", processes: [] } }))!;
    expect(fs.existsSync(stale)).toBe(recycled);
    if (recycled) { expect(changed).toBe(true); expect(report.removed).toEqual([]); }
    else {
      expect(report.removed).toHaveLength(1);
      expect(report.held).toContainEqual(expect.objectContaining({ reason: "git-checkout" }));
    }
    expect(fs.readFileSync(path.join(checkout, "file.txt"), "utf8")).toBe("export");
    expect(fs.readFileSync(path.join(shared, "config"), "utf8")).toBe("shared state");
  } finally {
    for (const patch of patches.reverse()) patch.mockRestore();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  }
});

test("an unreadable temp tree stays with an explicit inspection hold", async () => {
  const root = tempRoot();
  const directory = aged(root, "llv-unreadable", 3 * DAY);
  const original = fs.readdirSync;
  const read = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
    if (String(args[0]) === directory) throw new Error("fixture access denied");
    return original(...args);
  }) as typeof fs.readdirSync);
  try {
    const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY });
    expect(report.removed).toEqual([]);
    expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "unreadable-tree" })]);
    expect(fs.existsSync(directory)).toBe(true);
  } finally { read.mockRestore(); }
});

test("an empty .git marker a cache writes is not a checkout, and its stale root goes", async () => {
  const root = tempRoot();
  const directory = aged(root, "llv-stage-cache", 3 * DAY);
  const cache = path.join(directory, "tmp/uvcache/sdists-v9");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, ".git"), "");
  const when = new Date(Date.now() - 3 * DAY);
  for (const entry of [path.join(cache, ".git"), cache, path.join(directory, "tmp/uvcache"), path.join(directory, "tmp"), directory]) fs.utimesSync(entry, when, when);
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, worktrees: [], maxAgeMs: DAY });
  expect(report.removed.map((removal) => path.basename(removal.path))).toEqual(["llv-stage-cache"]);
  expect(fs.existsSync(directory)).toBe(false);
});

test.each(["gitdir", "unrecognized metadata", ""])("damaged Git metadata %j keeps a role checkout and its source", async marker => {
  const root = tempRoot();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (args: string[]) => execFileSync("git", ["-c", "user.name=Sweep Test", "-c", "user.email=sweep@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
  git(["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "input.txt"), "preserved input");
  git(["add", "."]); git(["commit", "-qm", "initial"]);
  const role = path.join(root, "llv-review-export");
  const checkout = path.join(role, "checkout");
  git(["worktree", "add", "-q", "-b", "topic/export", checkout]);
  const source = path.join(checkout, "unique-source.ts");
  fs.writeFileSync(source, "export const privateWork = 42;\n");
  fs.writeFileSync(path.join(checkout, ".git"), marker);
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY, now: () => Date.now() + 8 * DAY });
  expect(report.removed).toEqual([]);
  expect(report.held).toEqual([expect.objectContaining({ path: role, reason: "git-checkout" })]);
  expect(fs.readFileSync(source, "utf8")).toBe("export const privateWork = 42;\n");
});

test("a bare repository missing HEAD retains its unpublished objects and ref", async () => {
  const root = tempRoot();
  const bare = path.join(root, "llv-bare-export");
  fs.mkdirSync(bare);
  const git = (args: string[], input?: string) => execFileSync("git", ["-c", "user.name=Sweep Test", "-c", "user.email=sweep@example.invalid", ...args], { cwd: bare, encoding: "utf8", input }).trim();
  git(["init", "--bare", "-q"]);
  const blob = git(["hash-object", "-w", "--stdin"], "unpublished source\n");
  const tree = git(["mktree"], `100644 blob ${blob}\tunique-source.txt\n`);
  const tip = git(["commit-tree", tree, "-m", "unpublished work"]);
  git(["update-ref", "refs/heads/private", tip]);
  fs.unlinkSync(path.join(bare, "HEAD"));
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY, now: () => Date.now() + 8 * DAY });
  expect(report.removed).toEqual([]);
  expect(report.held).toEqual([expect.objectContaining({ path: bare, reason: "git-checkout" })]);
  expect(fs.existsSync(path.join(bare, "objects", blob.slice(0, 2), blob.slice(2)))).toBe(true);
  expect(fs.readFileSync(path.join(bare, "refs/heads/private"), "utf8").trim()).toBe(tip);
});

test.skipIf(process.platform !== "linux")("temp holds count one physical checkout through namespace aliases once", async () => {
  const root = tempRoot();
  const directory = aged(root, "llv-aliased-export", 3 * DAY);
  fs.writeFileSync(path.join(directory, ".git"), "gitdir: retained repository metadata");
  fs.writeFileSync(path.join(directory, "unique.log"), Buffer.alloc(256 * 1024, 1));
  const options = { scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY, now: () => Date.now() + 8 * DAY };
  const single = await sweepStaleTempDirs({ ...options, roots: [{ path: root, via: "" }] });
  const report = await sweepStaleTempDirs({ ...options, roots: [{ path: root, via: "" }, { path: root, via: "/proc/self/root" }] });
  expect(report.held).toHaveLength(1);
  expect(report.kept.worktree).toBe(1);
  expect(tempSweepStatus(report)?.heldBytes).toEqual(tempSweepStatus(single)?.heldBytes);
  expect(fs.existsSync(directory)).toBe(true);
});

test("overlapping temp roots partition retained allocations", async () => {
  const root = tempRoot();
  const parent = aged(root, "llv-outer-export", 3 * DAY);
  const jobs = path.join(parent, "jobs");
  fs.mkdirSync(jobs);
  const child = aged(jobs, "llv-inner-export", 3 * DAY);
  for (const directory of [parent, child]) fs.writeFileSync(path.join(directory, ".git"), "gitdir: retained metadata");
  fs.writeFileSync(path.join(child, "unique.log"), Buffer.alloc(256 * 1024, 1));
  const options = { scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY, now: () => Date.now() + 8 * DAY };
  const single = await sweepStaleTempDirs({ ...options, roots: [{ path: root, via: "" }] });
  const report = await sweepStaleTempDirs({ ...options, roots: [{ path: root, via: "" }, { path: jobs, via: "" }] });
  expect(report.held).toHaveLength(2);
  expect(report.held?.find(row => row.path === child)?.bytes).toBeGreaterThanOrEqual(256 * 1024);
  expect(tempSweepStatus(report)?.heldBytes).toEqual(tempSweepStatus(single)?.heldBytes);
  expect(fs.existsSync(child)).toBe(true);
});

const noProcesses: ProcessScan = { ownNamespace: null, processes: [] };
function boundedFixture() {
  const root = tempRoot();
  const directory = aged(root, "llv-bounded", 2 * DAY);
  const options: TempSweepOptions = { roots: [{ path: root, via: "" }], scan: noProcesses, maxAgeMs: DAY };
  return { root, directory, options };
}

test("a stale-looking tree with a fresh deep write is young", async () => {
  const { directory, options } = boundedFixture();
  fs.writeFileSync(path.join(directory, "node_modules/pkg/index.js"), "fresh");
  const report = await sweepStaleTempDirs(options);
  expect(fs.existsSync(directory)).toBeTrue();
  expect(report.kept.young).toBe(1);
});

test("a restored mtime with a fresh ctime is young", async () => {
  const { directory, options } = boundedFixture();
  const file = path.join(directory, "node_modules/pkg/index.js");
  fs.writeFileSync(file, "restored");
  fs.utimesSync(file, 1, 1);
  expect((await realSweep({ ...options, inspect: (dir, settings) => inspectTree(dir, { ...settings, stat: target => {
    const stat = fs.lstatSync(target); if (target !== file) stat.ctimeMs = stat.mtimeMs; return stat;
  } }) })).kept.young).toBe(1);
  expect(fs.existsSync(file)).toBeTrue();
});

test("a stale scratch tree survives its own quarantine rename ctime", async () => {
  const { directory, options } = boundedFixture();
  const inspect = (target: string, settings: Parameters<typeof inspectTree>[1]) => inspectTree(target, { ...settings, stat: file => {
    const stat = fs.lstatSync(file);
    if (file !== target || !path.basename(target).startsWith(".delegatus-trash-")) stat.ctimeMs = stat.mtimeMs;
    return stat;
  } });
  const report = await realSweep({ ...options, inspect });
  expect(report.removed).toHaveLength(1);
  expect(fs.existsSync(directory)).toBeFalse();
});

test("hard-linked dependency ctimes do not keep a stale tree", async () => {
  const { root, directory, options } = boundedFixture();
  const file = path.join(directory, "node_modules/pkg/index.js");
  fs.linkSync(file, path.join(root, "link"));
  const report = await realSweep({ ...options, inspect: (dir, settings) => inspectTree(dir, { ...settings, stat: target => {
    const stat = fs.lstatSync(target);
    if (stat.isDirectory() || stat.nlink === 1) stat.ctimeMs = stat.mtimeMs;
    return stat;
  } }) });
  expect(report.removed).toHaveLength(1);
  expect(fs.existsSync(path.join(root, "link"))).toBeTrue();
});

test.each(["entry-limit", "unreadable-tree", "mount-boundary", "changed-during-inspection"] as const)("a %s inspection holds its tree", async reason => {
  const { directory, options } = boundedFixture();
  const report = await realSweep({ ...options, inspect: (dir, settings) => {
    if (reason === "entry-limit") return inspectTree(dir, { ...settings, threshold: Infinity, limit: 2 });
    if (reason === "mount-boundary") return inspectTree(dir, { ...settings, mounts: [path.join(dir, "node_modules")] });
    return inspectTree(dir, { ...settings, threshold: Infinity, stat: target => {
      if (target.endsWith("index.js")) throw Object.assign(new Error("fixture"), { code: reason === "unreadable-tree" ? "EACCES" : "ENOENT" });
      return fs.lstatSync(target);
    } });
  } });
  expect(report.held?.[0]?.reason).toBe(reason);
  expect(fs.existsSync(directory)).toBeTrue();
});

test("a device boundary is held and mountinfo octal escapes are decoded", () => {
  const { directory } = boundedFixture();
  const result = inspectTree(directory, { threshold: Infinity, stat: file => {
    const stat = fs.lstatSync(file);
    if (file.endsWith("pkg")) stat.dev += 1;
    return stat;
  } });
  expect(result.hold).toBe("mount-boundary");
  expect(mountPointsUnder("/example space", "", () => "1 2 0:3 / /example\\040space/child rw - ext4 disk rw")).toEqual(["/example space/child"]);
});

test("a .delegatus-keep file pins a stale tree", async () => {
  const { directory, options } = boundedFixture();
  plantKeepMarker(path.join(directory, ".delegatus-keep"), "");
  const report = await sweepStaleTempDirs(options);
  expect(report.held?.[0]?.reason).toBe("pinned");
  expect(fs.existsSync(directory)).toBeTrue();
});

test("a starting conversation's cwd keeps a stale tree", async () => {
  const { directory, options } = boundedFixture();
  const report = await sweepStaleTempDirs({ ...options, conversationCwds: () => [path.join(directory, "node_modules/pkg")] });
  expect(report.kept.inUse).toBe(1);
  expect(fs.existsSync(directory)).toBeTrue();
});

test("the full freshness walk runs again right before removal", async () => {
  const { directory, options } = boundedFixture();
  let reads = 0;
  const report = await sweepStaleTempDirs({ ...options, currentScan: () => {
    if (++reads === 2) fs.writeFileSync(path.join(directory, "node_modules/pkg/index.js"), "late write");
    return noProcesses;
  } });
  expect(report.kept.young).toBe(1);
  expect(fs.existsSync(directory)).toBeTrue();
});

test("a holder found after the rename restores the tree", async () => {
  const { root, directory, options } = boundedFixture();
  const report = await sweepStaleTempDirs({ ...options, currentScan: () => {
    const trash = fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"));
    return trash ? { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, paths: [path.join(root, trash)] }] } : noProcesses;
  } });
  expect(report.kept.inUse).toBe(1);
  expect(fs.existsSync(directory)).toBeTrue();
});

test("dry-run reports what it would remove and renames nothing", async () => {
  const { directory, options } = boundedFixture();
  const report = await sweepStaleTempDirs({ ...options, mode: "dry-run" });
  expect(report.removed).toHaveLength(1);
  expect(fs.existsSync(directory)).toBeTrue();
});

test("a failed journal chunk leaves the original inode and no partial intent", async () => {
  const { root, directory } = boundedFixture();
  const journal = path.join(root, ".delegatus-sweep-test.json");
  const original = fs.statSync(directory);
  const write = fs.writeFileSync;
  let chunks = 0;
  const spy = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    if (typeof args[0] === "number" && ++chunks === 2) throw new Error("journal write refused");
    write(...args);
  });
  try {
    await expect(removeTreeViaTrash(directory, { journal, held: () => false })).rejects.toThrow("journal write refused");
  } finally { spy.mockRestore(); }
  expect(fs.readdirSync(root)).toEqual([path.basename(directory)]);
  expect(fs.statSync(directory).ino).toBe(original.ino);
  expect(fs.readFileSync(path.join(directory, "file.txt"), "utf8")).toBe("export");
});

test("an interrupted removal replays a multi-batch snapshot on the next sweep", async () => {
  const { root, directory, options } = boundedFixture();
  options.now = () => Date.UTC(2035, 0);
  for (let index = 0; index < 1200; index++) fs.writeFileSync(path.join(directory, `data-λ-${index}`), "");
  const report = await sweepStaleTempDirs({ ...options, remove: async (_directory, mutationStarted) => {
    mutationStarted(); throw new Error("interrupted");
  } });
  expect(report.errors).toHaveLength(1);
  expect(fs.existsSync(directory)).toBeFalse();
  expect(fs.readdirSync(root).some(name => name.startsWith(".delegatus-trash-"))).toBeTrue();
  const journal = fs.readdirSync(root).find(name => name.startsWith(".delegatus-sweep-"))!;
  const { snapshot } = JSON.parse(fs.readFileSync(path.join(root, journal), "utf8"));
  expect(Object.keys(snapshot.entries)).toHaveLength(snapshot.count);
  expect(snapshot.entries["data-λ-1199"].kind).toBe("file");
  const resumed = await sweepStaleTempDirs(options);
  expect(resumed.trashFinished).toBe(1);
  expect(fs.readdirSync(root)).toEqual([]);
});

test.each(["fresh-write", "pin", "git-metadata", "worktree-owner", "entry-limit", "post-scan-new", "post-scan-change"])("trash replay preserves new or uncertain content: %s", async kind => {
  const { root, directory, options } = boundedFixture();
  const interrupted = await realSweep({ ...options, now: () => Date.now() + 2 * DAY, remove: async (_directory, mutationStarted) => {
    mutationStarted(); throw new Error("interrupted");
  } });
  expect(interrupted.errors).toHaveLength(1);
  const trash = path.join(root, fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"))!);
  if (kind === "fresh-write") fs.writeFileSync(path.join(trash, "unique.txt"), "new operator data");
  if (kind === "pin") plantKeepMarker(path.join(trash, ".delegatus-keep"), "");
  if (kind === "git-metadata") fs.mkdirSync(path.join(trash, ".git"));
  if (kind === "worktree-owner") options.currentWorktrees = () => [directory];
  if (kind === "post-scan-new" || kind === "post-scan-change") {
    let changed = false;
    options.currentScan = () => {
      const currentTrash = fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"));
      if (currentTrash && !changed) {
        changed = true;
        const target = path.join(root, currentTrash, kind === "post-scan-new" ? "scan-created.txt" : "file.txt");
        fs.writeFileSync(target, kind === "post-scan-new" ? "new scan data" : "changed scan data");
      }
      return noProcesses;
    };
  }
  if (kind === "entry-limit") options.inspect = (candidate, settings) => candidate === trash
    ? { newestMs: 0, entries: 200_001, hold: "entry-limit" } : inspectTree(candidate, { ...settings, threshold: Infinity });
  const resumed = await realSweep({ ...options, now: () => Date.now() + 2 * DAY });
  expect(resumed.trashFinished).toBe(0);
  expect(fs.existsSync(directory) || fs.existsSync(trash)).toBeTrue();
  const preservedRoot = fs.existsSync(directory) ? directory : trash;
  const preservedFile = kind === "fresh-write" ? "unique.txt" : kind === "pin" ? ".delegatus-keep"
    : kind === "git-metadata" ? ".git" : kind === "post-scan-new" ? "scan-created.txt" : "file.txt";
  expect(fs.existsSync(path.join(preservedRoot, preservedFile))).toBeTrue();
  if (kind === "post-scan-change") expect(fs.readFileSync(path.join(preservedRoot, "file.txt"), "utf8")).toBe("changed scan data");
});

test("a fresh file created after the post-rename inspection is preserved", async () => {
  const { root, directory, options } = boundedFixture(); let created = false;
  options.currentScan = () => {
    const name = fs.readdirSync(root).find(entry => entry.startsWith(".delegatus-trash-"));
    if (name && !created) { created = true; fs.writeFileSync(path.join(root, name, "late-unique.txt"), "keep"); }
    return noProcesses;
  };
  const report = await realSweep({ ...options, now: () => Date.now() + 2 * DAY });
  expect(created).toBeTrue();
  expect(fs.existsSync(directory)).toBeTrue();
  expect(fs.readFileSync(path.join(directory, "late-unique.txt"), "utf8")).toBe("keep");
  expect(report.removed).toEqual([]);
});


test("a symlink inside a removed tree is unlinked and its target survives", async () => {
  const { root, directory, options } = boundedFixture();
  const outside = path.join(root, "foreign"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep"), "fresh outside");
  fs.symlinkSync(outside, path.join(directory, "outside"));
  const report = await realSweep({ ...options, now: () => Date.now() + 2 * DAY });
  expect(report.removed).toHaveLength(1); expect(fs.existsSync(directory)).toBeFalse();
  expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("fresh outside");
});

test.each(["argv", "maps"])("a process reference through %s keeps a stale tree", async kind => {
  const { directory, options } = boundedFixture();
  if (kind === "argv") {
    await started(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", path.join(directory, "future-script")], { stdio: "ignore", env: { PATH: process.env.PATH, NODE_ENV: "test" } }));
    options.currentScan = scanProcesses;
  } else options.scan = { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, paths: [path.join(directory, "mapped.so")] }] };
  const report = await sweepStaleTempDirs(options);
  expect(report.kept.inUse).toBe(1); expect(fs.existsSync(directory)).toBeTrue();
});


test.skipIf(process.platform !== "linux")("a post-rename holder through a proc root alias restores the temp tree", async () => {
  const { root, directory, options } = boundedFixture();
  const report = await sweepStaleTempDirs({ ...options, roots: [{ path: root, via: "/proc/self/root" }], currentScan: () => {
    const trash = fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"));
    return trash ? { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, paths: [path.join(root, trash)] }] } : noProcesses;
  } });
  expect(report.removed).toEqual([]); expect(report.kept.inUse).toBe(1);
  expect(fs.existsSync(directory)).toBeTrue();
});


test("portable process scans include a registered config root outside system temp", () => {
  const root = tempRoot(), config = path.join(root, "config"); fs.mkdirSync(config);
  const list = spyOn(procBackend, "listProcesses").mockReturnValue([]);
  const descriptors = spyOn(procBackend, "scanFdTargetsUnder").mockImplementation((directory, visit) => {
    if (directory === config) visit(path.join(config, "held"), 456, () => false);
  });
  try {
    const scan = scanProcesses(path.join(root, "missing-proc"), [config]);
    expect(scan.processes.find(process => process.pid === 456)?.paths).toEqual([path.join(config, "held")]);
  } finally { descriptors.mockRestore(); list.mockRestore(); }
});


test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable retained directory does not abort the sweep or its report", async () => {
  const root = tempRoot();
  const a = aged(root, "llv-a", 2 * DAY), b = aged(root, "llv-b", 2 * DAY);
  const locked = path.join(a, "locked"); fs.mkdirSync(locked); fs.chmodSync(locked, 0);
  try {
    const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], maxAgeMs: DAY,
      scan: { ownNamespace: null, processes: [{ pid: 123, namespace: null, stamped: false, paths: [a] }] } });
    expect(report.removed.map(row => row.path)).toContain(b);
    expect(fs.existsSync(a)).toBeTrue();
    recordTempSweep(report);
    expect(tempSweepStatus()?.at).toBe(report.at);
  } finally { fs.chmodSync(locked, 0o700); }
});


test("a refused inspection is recorded and the next candidate is still handled", async () => {
  const root = tempRoot();
  const held = aged(root, "llv-a-refused", 3 * DAY);
  const stale = aged(root, "llv-b-stale", 3 * DAY);
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] }, maxAgeMs: DAY,
    inspect: (directory, options) => { if (directory === held) throw new Error("fixture observation refused"); return inspectTree(directory, { ...options, threshold: Infinity }); },
    now: () => Date.now() + 4 * DAY });
  expect(report.errors.some(error => error.includes("fixture observation refused"))).toBeTrue();
  expect(fs.existsSync(held)).toBeTrue();
  expect(report.removed.map(row => row.path)).toContain(stale);
});

test("a failed production sweep records a fresh failed report before refusing", async () => {
  const root = tempRoot();
  const roots = [{ path: root, via: "" }];
  const scan = { ownNamespace: null, get processes(): never { throw new Error("fixture process observation refused"); } };
  await expect(runTempSweep({ NODE_ENV: "test", LLV_TEMP_SWEEP_MAX_AGE_HOURS: "24" }, { roots, scan })).rejects.toThrow("fixture process observation refused");
  const status = tempSweepStatus();
  expect(status?.failed).toBeTrue();
  expect(status?.errors).toBe(1);
});

test("temp cleanup protects a live owner without loading full registry history", async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"llv-temp-projection-"));
  const held=path.join(root,"llv-held-candidate");fs.mkdirSync(held);
  fs.writeFileSync(path.join(held,"retained.txt"),"keep");
  const registry=agentRegistry();
  registry.upsert({key:{engine:"codex",sessionId:"temp-protection-fixture"},artifactPath:path.join(root,"owner.jsonl"),
    cwd:held,status:"live",host:null,accountId:null,claimEpoch:0,claimOwner:null,pendingAction:null});
  const full=spyOn(registry,"readOnlySnapshot").mockImplementation(()=>{throw new Error("full history must not be read for cwd protection");});
  try {
    const report=await runTempSweepInHelper({NODE_ENV:"test",LLV_TEMP_SWEEP:"dry-run",LLV_TEMP_SWEEP_MAX_AGE_HOURS:"24"},{
      roots:[{path:root,via:""}],scan:{ownNamespace:null,processes:[]},now:()=>Date.now()+3*86400000});
    expect(report?.failed).not.toBe(true);
    expect(report?.kept.inUse).toBe(1);
    expect(report?.removed).toEqual([]);
    expect(fs.readFileSync(path.join(held,"retained.txt"),"utf8")).toBe("keep");
    expect(full).not.toHaveBeenCalled();
  } finally {full.mockRestore();fs.rmSync(root,{recursive:true,force:true});}
});

test.each([false, true])("a registered attempt root skips inspection even when its marker write is interrupted (%s)", async marked => {
  const root = tempRoot();
  const owned = aged(root, "llv-stage-ledger", 2 * DAY), plain = aged(root, "llv-stage-plain", 2 * DAY);
  if (marked) fs.writeFileSync(path.join(owned, ".delegatus-attempt-owner"), "attempt-temp.sqlite\n");
  fs.writeFileSync(path.join(owned, "payload"), "kept");
  const inspected: string[] = [], measured: string[] = [];
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }],
    scan: { ownNamespace: null, processes: [] }, attemptLedger: directory => directory === owned,
    inspect: (directory, settings) => {
      inspected.push(directory);
      return inspectTree(directory, { ...settings, threshold: Infinity, stat: file => { const stat = fs.lstatSync(file); stat.ctimeMs = stat.mtimeMs; return stat; } });
    },
    measure: async directory => { measured.push(directory); return 1; } });
  expect(report.removed.map(removal => removal.path)).toEqual([plain]);
  expect(fs.existsSync(plain)).toBeFalse();
  expect(fs.readFileSync(path.join(owned, "payload"), "utf8")).toBe("kept");
  expect(report.kept.ledger).toBe(1); expect(report.kept.inUse).toBe(0); expect(report.held).toEqual([]);
  expect(inspected).not.toContain(owned); expect(measured).not.toContain(owned);
});

test("a marked root the attempt ledger does not list stays and is reported as held", async () => {
  const root = tempRoot();
  const listed = aged(root, "llv-stage-listed", 2 * DAY), unlisted = aged(root, "llv-stage-unlisted", 2 * DAY);
  for (const directory of [listed, unlisted]) fs.writeFileSync(path.join(directory, ".delegatus-attempt-owner"), "attempt-temp.sqlite\n");
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }],
    scan: { ownNamespace: null, processes: [] }, attemptLedger: directory => directory === listed });
  expect(report.removed).toEqual([]); expect(fs.existsSync(unlisted)).toBeTrue();
  expect(report.kept.ledger).toBe(2); expect(report.kept.inUse).toBe(0);
  expect(report.held).toEqual([{ path: unlisted, via: "", reason: "attempt-owner-unlisted", bytes: 0 }]);
  expect(tempSweepStatus(report)?.heldCounts).toEqual({ "attempt-owner-unlisted": 1 });
});

// The integration keeps W4 restoration and retention's last dispatch fence.
test.each([false, true])("trash custody follows the removal boundary (started=%s)", async started => {
  const { removeTreeViaTrash, finishTreeTrash } = await import("./tempSweep");
  const root = tempRoot(), directory = path.join(root, "root"), journal = path.join(root, "intent.json");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "payload"), "preserved bytes");
  fs.writeFileSync(path.join(directory, "disposable"), "remove first");
  const inode = fs.statSync(directory).ino;
  const failure = new Error("fixture native removal interrupted");
  await expect(removeTreeViaTrash(directory, { journal, held: () => false,
    remove: async (trash, markStarted) => {
      if (started) { markStarted(); fs.unlinkSync(path.join(trash, "disposable")); }
      throw failure;
    },
  })).rejects.toBe(failure);
  expect(fs.existsSync(journal)).toBe(started);
  expect(fs.existsSync(directory)).toBe(!started);
  if (started) {
    const { trash } = JSON.parse(fs.readFileSync(journal, "utf8")) as { trash: string };
    expect(fs.statSync(trash).ino).toBe(inode);
    expect(fs.readFileSync(path.join(trash, "payload"), "utf8")).toBe("preserved bytes");
    expect(fs.existsSync(path.join(trash, "disposable"))).toBeFalse();
    // A final dispatch refusal retains the interrupted tree and its intent.
    expect(await finishTreeTrash(journal, () => false, undefined, undefined, false, () => false)).toBeFalse();
    expect(fs.readFileSync(path.join(trash, "payload"), "utf8")).toBe("preserved bytes");
    expect(fs.existsSync(journal)).toBeTrue();
    expect(await finishTreeTrash(journal, () => false, undefined, undefined, false, () => true)).toBeTrue();
  } else {
    expect(fs.statSync(directory).ino).toBe(inode);
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("preserved bytes");
    expect(fs.readFileSync(path.join(directory, "disposable"), "utf8")).toBe("remove first");
    expect(await removeTreeViaTrash(directory, { journal, held: () => false })).toBeTrue();
  }
  expect(fs.readdirSync(root)).toEqual([]);
});

test.each(["before-start", "partial-removal", "replacement", "acquired-original"] as const)(
  "replay refusal retains the correct removal custody (%s)", async kind => {
    const { removeTreeViaTrash, finishTreeTrash } = await import("./tempSweep");
    const root = tempRoot(), directory = path.join(root, "root"), journal = path.join(root, "intent.json");
    fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "preserved bytes");
    fs.writeFileSync(path.join(directory, "disposable"), "remove first");
    const inode = fs.statSync(directory).ino;
    await expect(removeTreeViaTrash(directory, { journal, disposable: true, held: () => false, remove: async (_trash, started) => {
      started(); throw new Error("interrupted writer");
    } })).rejects.toThrow("interrupted writer");
    const { trash } = JSON.parse(fs.readFileSync(journal, "utf8")) as { trash: string };
    let preserved = trash;
    const refusal = new Error("replay removal refused");
    const result = finishTreeTrash(journal, () => false, async (target, started) => {
      if (kind === "partial-removal") { started(); fs.unlinkSync(path.join(target, "disposable")); }
      if (kind === "replacement") {
        preserved = path.join(root, "retained"); fs.renameSync(target, preserved);
        fs.mkdirSync(target); fs.writeFileSync(path.join(target, "replacement"), "keep replacement");
      }
      if (kind === "acquired-original") {
        fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "replacement"), "keep acquired original");
      }
      throw refusal;
    }, undefined, true);
    if (kind === "acquired-original") {
      try { await result; throw new Error("expected refusal"); }
      catch (error) { expect((error as Error).cause).toBe(refusal); }
    } else await expect(result).rejects.toBe(refusal);
    if (kind === "before-start") preserved = directory;
    expect(fs.statSync(preserved).ino).toBe(inode);
    expect(fs.readFileSync(path.join(preserved, "payload"), "utf8")).toBe("preserved bytes");
    expect(fs.existsSync(journal)).toBe(kind !== "before-start");
    if (kind === "before-start") {
      expect(fs.existsSync(trash)).toBeFalse();
      expect(await removeTreeViaTrash(directory, { journal, held: () => false })).toBeTrue();
    } else if (kind === "partial-removal") {
      expect(fs.existsSync(directory)).toBeFalse();
      expect(fs.existsSync(path.join(trash, "disposable"))).toBeFalse();
      expect(await finishTreeTrash(journal, () => false, undefined, undefined, true)).toBeTrue();
    } else {
      const replacement = kind === "replacement" ? trash : directory;
      expect(fs.readFileSync(path.join(replacement, "replacement"), "utf8"))
        .toBe(kind === "replacement" ? "keep replacement" : "keep acquired original");
    }
  });


/* Strays (`/tmp` and `/var/tmp` trees of any name). Every fixture below uses
 * an isolated root the test made and names it as the stray root; the real
 * temp roots are never read or touched. */
function strayFixture(root: string, name: string, ageMs = 2 * DAY): string {
  const directory = aged(root, name, ageMs);
  fs.chmodSync(directory, 0o700);
  return directory;
}
const strayOptions = (root: string, extra: Partial<TempSweepOptions> = {}): TempSweepOptions => ({
  roots: [{ path: root, via: "" }], scan: noProcesses, maxAgeMs: DAY,
  stray: { maxAgeMs: 12 * HOUR, keep: [], roots: [root] }, ...extra,
});

test("the stray policy defaults to 12 h, reads hours and keep prefixes, and 0 turns it off", () => {
  expect(strayTempPolicy({})).toEqual({ maxAgeMs: 12 * HOUR, keep: [] });
  expect(strayTempPolicy({ LLV_TEMP_STRAY_MAX_AGE_HOURS: "6", LLV_TEMP_STRAY_KEEP: "keepme-, notes" })).toEqual({ maxAgeMs: 6 * HOUR, keep: ["keepme-", "notes"] });
  expect(strayTempPolicy({ LLV_TEMP_STRAY_MAX_AGE_HOURS: "0" })).toBeNull();
  expect(strayTempPolicy({ LLV_TEMP_STRAY_MAX_AGE_HOURS: "0.1" })?.maxAgeMs).toBe(HOUR);
  expect(strayTempPolicy({ LLV_TEMP_STRAY_MAX_AGE_HOURS: "soon" })?.maxAgeMs).toBe(12 * HOUR);
});

test("a stale private stray of any name is removed with its proof, and owned names keep their 24 h floor", async () => {
  const root = tempRoot();
  const review = strayFixture(root, "rev-head-export", 13 * HOUR);
  const verify = strayFixture(root, "verify.x1Yz", 30 * HOUR);
  const owned = aged(root, "llv-review-young", 13 * HOUR);
  const report = await sweepStaleTempDirs(strayOptions(root));
  expect(report.removed.map(row => path.basename(row.path)).sort()).toEqual(["rev-head-export", "verify.x1Yz"]);
  for (const directory of [review, verify]) expect(fs.existsSync(directory)).toBeFalse();
  expect(fs.existsSync(owned)).toBeTrue();
  const removal = report.removed.find(row => path.basename(row.path) === "rev-head-export")!;
  expect(removal).toMatchObject({ kind: "stray", provenance: "age-liveness", ageHours: 13 });
  expect(removal.bytes).toBeGreaterThan(0);
  expect(removal.proof).toMatchObject({ uid: process.getuid?.() ?? null, mode: "700", processes: 0, entries: 5 });
  expect(Date.parse(removal.proof!.newestWriteAt)).toBeLessThan(Date.now() - 12 * HOUR);
  expect(report.stray).toEqual({ maxAgeHours: 12, removed: 2, removedBytes: report.removedBytes, agentLedger: 0, deferred: 0 });
  expect(report.kept.young).toBe(1);
  expect(tempSweepStatus(report)?.summary).toContain("strays older than 12 h in /tmp and /var/tmp: 2 removed");
});

test("keep-list entries, configured prefixes, foreign owners, shared modes, links and files are never strays", async () => {
  const root = tempRoot();
  const kept = ["systemd-private-abc-colord.service-x", ".X11-unix", ".ICE-unix", "tmux-1000", "ssh-XXXXabc", "claude-1000",
    "snap-private-tmp", "delegatus-gate-record-A1b2C3", "llv-spawn-sandbox", "llv-gate", "notes-operator"].map(name => strayFixture(root, name));
  const shared = aged(root, "shared-mode", 2 * DAY);
  fs.chmodSync(shared, 0o755);
  const target = strayFixture(tempRoot(), "link-target");
  fs.symlinkSync(target, path.join(root, "linked"));
  fs.writeFileSync(path.join(root, "plain-file"), "not a directory");
  const report = await sweepStaleTempDirs(strayOptions(root, { stray: { maxAgeMs: 12 * HOUR, keep: ["notes-"], roots: [root] } }));
  expect(report.removed).toEqual([]);
  for (const directory of [...kept, shared, target, path.join(root, "linked"), path.join(root, "plain-file")]) expect(fs.existsSync(directory)).toBeTrue();
  expect(report.held).toEqual([expect.objectContaining({ path: shared, reason: "shared-access" })]);
  expect(isStrayTempName("claude-1000")).toBeFalse();
  expect(isStrayTempName("claude-review")).toBeTrue();
  // A directory another uid owns, as this service sees it, is not a candidate.
  const foreign = strayFixture(root, "rev-foreign-owner");
  const foreignReport = await sweepStaleTempDirs(strayOptions(root, { uid: (process.getuid?.() ?? 1000) + 1 }));
  expect(foreignReport.removed).toEqual([]);
  expect(fs.existsSync(foreign)).toBeTrue();
  // Without a uid there is no ownership proof at all.
  expect((await sweepStaleTempDirs(strayOptions(root, { uid: null }))).removed).toEqual([]);
});

test.each(["the root", "a parent of the root"])("a stray read through a link at %s is never swept", async linkedAt => {
  const real = tempRoot();
  const nested = path.join(real, "var", "tmp");
  fs.mkdirSync(nested, { recursive: true });
  const directory = strayFixture(nested, "rev-behind-link");
  const link = path.join(tempRoot(), "link");
  fs.symlinkSync(linkedAt === "the root" ? nested : real, link);
  const root = linkedAt === "the root" ? link : path.join(link, "var", "tmp");
  const report = await sweepStaleTempDirs(strayOptions(root));
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(directory)).toBeTrue();
  // The same tree goes when its root is named without the link.
  expect((await sweepStaleTempDirs(strayOptions(nested))).removed.map(row => row.path)).toEqual([directory]);
});

test("a stale stray with one young write deep in its tree is young", async () => {
  const root = tempRoot();
  const directory = strayFixture(root, "verify-deep-write", 3 * DAY);
  fs.mkdirSync(path.join(directory, "a", "b", "c"), { recursive: true });
  fs.writeFileSync(path.join(directory, "a", "b", "c", "fresh.log"), "written an hour ago");
  const hourAgo = new Date(Date.now() - HOUR);
  for (const entry of ["a/b/c/fresh.log", "a/b/c", "a/b", "a"]) fs.utimesSync(path.join(directory, entry), hourAgo, hourAgo);
  fs.utimesSync(directory, new Date(Date.now() - 3 * DAY), new Date(Date.now() - 3 * DAY));
  const report = await sweepStaleTempDirs(strayOptions(root));
  expect(report.removed).toEqual([]);
  expect(report.kept.young).toBe(1);
  expect(fs.existsSync(path.join(directory, "a", "b", "c", "fresh.log"))).toBeTrue();
});

test.skipIf(process.platform !== "linux")("a live descriptor deep in a stray tree keeps it", async () => {
  const root = tempRoot();
  const directory = strayFixture(root, "llvs-deep-fd");
  const deep = path.join(directory, "node_modules", "pkg", "index.js");
  const holder = await started(spawn("sh", ["-c", "exec 3<\"$1\"; exec sleep 30", "sh", deep], { stdio: "ignore", cwd: tempRoot() }));
  const report = await sweepStaleTempDirs({ ...strayOptions(root), scan: undefined, procRoot: fixtureProcRoot([holder]) });
  expect(report.removed).toEqual([]);
  expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "process_reference" })]);
  expect(fs.existsSync(deep)).toBeTrue();
});

test.skipIf(process.platform !== "linux")("a stray holding a Unix socket stays", async () => {
  const root = tempRoot();
  const directory = strayFixture(root, "review-with-socket");
  fs.mkdirSync(path.join(directory, "run"));
  execFileSync("python3", ["-I", "-c", "import os, socket, sys; os.chdir(sys.argv[1]); socket.socket(socket.AF_UNIX).bind('agent.sock')", path.join(directory, "run")]);
  const old = new Date(Date.now() - 2 * DAY);
  for (const entry of ["run/agent.sock", "run", "."]) fs.lutimesSync(path.join(directory, entry), old, old);
  const report = await sweepStaleTempDirs(strayOptions(root));
  expect(report.removed).toEqual([]);
  expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "socket" })]);
});

/** A process of this user that refuses inspection: it enters `directory`, which
 * it reads from stdin so its command line names nothing, takes `command` as its
 * kernel name and clears its dumpable flag (PR_SET_NAME is 15, PR_SET_DUMPABLE 4). */
async function refusingHolder(directory: string, command: string, extraArgs: string[] = []): Promise<ChildProcess> {
  const script = "import ctypes,os,sys,time; c=ctypes.CDLL(None); os.chdir(sys.stdin.readline().rstrip('\\n'))\n"
    + "c.prctl(15, sys.argv[1].encode(), 0, 0, 0); c.prctl(4, 0, 0, 0, 0); print('ready', flush=True); time.sleep(60)";
  const holder = spawn("python3", ["-I", "-c", script, command, ...extraArgs], { stdio: ["pipe", "pipe", "ignore"], cwd: tempRoot() });
  children.push(holder);
  holder.stdin!.end(directory + "\n");
  const [line] = await once(holder.stdout!, "data") as [Buffer];
  expect(line.toString().trim()).toBe("ready");
  return holder;
}
const refusalTests = test.skipIf(process.platform !== "linux" || process.getuid?.() === 0);
const exited = (child: ChildProcess) => new Promise<void>(resolve => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve();
  child.once("exit", () => resolve()); child.kill("SIGKILL");
});

refusalTests("a live process that refuses inspection keeps the stray it works in", async () => {
  const root = tempRoot();
  const directory = strayFixture(root, "rev-refusing-holder");
  const holder = await refusingHolder(directory, "python3");
  const proc = fixtureProcRoot([holder])!;
  // The kernel refuses this user the holder's links: only its record remains.
  expect(() => fs.readlinkSync(`/proc/${holder.pid}/cwd`)).toThrow();
  expect(scanProcesses(proc).processes).toEqual([expect.objectContaining({ pid: holder.pid, uninspectable: "python3", namespace: null })]);
  const options = { ...strayOptions(root), scan: undefined, procRoot: proc };
  const report = await sweepStaleTempDirs(options);
  expect(report.removed).toEqual([]);
  expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "process-scan-unverified" })]);
  expect(fs.existsSync(path.join(directory, "file.txt"))).toBeTrue();
  // The same tree goes once the holder is gone, so the hold was the holder.
  await exited(holder);
  expect((await sweepStaleTempDirs({ ...strayOptions(root), scan: undefined, procRoot: fixtureProcRoot([]) })).removed.map(row => row.path)).toEqual([directory]);
});

async function descriptorHolder(file: string) {
  const child = spawn("sh", ["-c", 'IFS= read -r file && exec 3<"$file" && echo ready && read -r done'], {
    cwd: tempRoot(), stdio: ["pipe", "pipe", "ignore"],
  });
  children.push(child);
  const ready = once(child.stdout, "data");
  child.stdin.write(file + "\n");
  await ready;
  return child;
}

async function checkProductionExpiry(refusal: "namespace" | "fd") {
  const root = tempRoot(), previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  try {
    const { store, directories } = seedWorkScratchFixture(root, 1, 1);
    try {
      const directory = directories[0]!;
      const payload = path.join(directory, "payload");
      const holder = refusal === "fd" ? await descriptorHolder(payload) : await refusingHolder(directory, "ssh-agent");
      const proc = fixtureProcRoot([holder])!;
      const fdDir = path.join(proc, String(holder.pid), "fd");
      if (refusal === "fd") {
        expect(scanProcesses(proc).processes[0]?.paths).toContain(payload);
        expect(fs.readlinkSync(path.join(proc, String(holder.pid), "ns", "mnt"))).toStartWith("mnt:[");
      }
      const scan = () => {
        if (refusal === "namespace") return scanProcesses(proc);
        const readdir = fs.readdirSync;
        const spy = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
          if (args[0] === fdDir) throw Object.assign(new Error("descriptor listing refused"), { code: "EACCES" });
          return readdir(...args);
        }) as typeof fs.readdirSync);
        try { return scanProcesses(proc); } finally { spy.mockRestore(); }
      };
      const observed = scan().processes;
      expect(observed).toMatchObject([{ pid: holder.pid, uninspectable: refusal === "namespace" ? "ssh-agent" : expect.any(String) }]);
      expect(observed[0]!.paths).not.toContain(payload);
      expect(observed[0]!.references?.some(arg => arg.includes(directory))).toBeFalse();
      const tick = () => runAttemptTempSweep({ scan, availableBytes: () => 412e9,
        references: (original, current, snapshot) => attemptReferencesClear(original, current, snapshot, async () => true),
      }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" });
      expect(await tick()).toMatchObject({ checked: 1, removed: 0, removedBytes: 0,
        outcomes: [expect.objectContaining({ reasonCode: "process_scan_unverified" })] });
      expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("fixture");
      await exited(holder);
      clock.mockReturnValue(store.owner(directory)!.checkedAt);
      expect(await tick()).toMatchObject({ checked: 1, removed: 1 });
      expect(fs.existsSync(directory)).toBeFalse();
    } finally { store.close(); }
  } finally {
    clock.mockRestore();
    closeAgentRegistryForTests();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  }
}
refusalTests("production expiry retains a daemon's unreadable cwd until the holder exits", () => checkProductionExpiry("namespace"));
test.skipIf(process.platform !== "linux")("production expiry retains an open payload when the fd listing is refused until the holder exits",
  () => checkProductionExpiry("fd"));

refusalTests("while a refusing daemon names a path inside the stray root, every stray stays", async () => {
  const root = tempRoot();
  const named = strayFixture(root, "rev-named-by-daemon");
  const other = strayFixture(root, "rev-unnamed");
  const holder = await refusingHolder(tempRoot(), "ssh-agent", ["-a", path.join(named, "agent.sock")]);
  const report = await sweepStaleTempDirs({ ...strayOptions(root), scan: undefined, procRoot: fixtureProcRoot([holder]) });
  expect(report.removed).toEqual([]);
  expect(report.held?.map(row => [row.path, row.reason]).sort()).toEqual([[named, "process_reference"], [other, "process-scan-unverified"]]);
});

refusalTests("a known daemon naming nothing in the stray root leaves the proof, which counts it", async () => {
  const root = tempRoot();
  const directory = strayFixture(root, "rev-beside-daemon");
  // The root itself is no path inside it.
  const holder = await refusingHolder(tempRoot(), "ssh-agent", ["-a", path.join(tempRoot(), "agent.sock"), `--tmpdir=${root}`]);
  const report = await sweepStaleTempDirs({ ...strayOptions(root), scan: undefined, procRoot: fixtureProcRoot([holder]) });
  expect(report.removed.map(row => row.path)).toEqual([directory]);
  expect(report.removed[0]!.proof).toMatchObject({ processes: 0, namespaces: 0, uninspectable: 1 });
});

/** A tree of each class this sweep removes, removable but for a holder. */
function classFixture(root: string, kind: "agent" | "gate" | "owned" | "stray"): string {
  const directory = path.join(root, { agent: "agyc-refused", gate: "delegatus-local-gate-R7f8G9", owned: "llv-refused-owner", stray: "rev-refused" }[kind]);
  fs.mkdirSync(directory, { mode: 0o700 });
  if (kind === "gate") {
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: root };
    delete env.LLV_GATE_SANDBOX_RECORD;
    const records = JSON.stringify(path.resolve(import.meta.dir, "../../scripts/gateSandboxRecords.ts"));
    // The supervisor dies without its exit cleanup, which leaves an orphan.
    expect(spawnSync(process.execPath, ["-e", `import { ownGateSandboxes, recordGateSandbox } from ${records};
      ownGateSandboxes(); recordGateSandbox(process.argv[1]); process.kill(process.pid, "SIGKILL");`, directory], { env, timeout: 30_000 }).signal).toBe("SIGKILL");
  }
  fs.writeFileSync(path.join(directory, "payload"), "kept");
  return directory;
}

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each(
  (["agent", "gate", "owned", "stray"] as const).flatMap(kind => (["a flag value", "a path"] as const).map(form => [kind, form] as const)),
)("a refusing process that names an %s tree in %s holds it", async (kind, form) => {
  const root = tempRoot();
  const directory = classFixture(root, kind);
  const file = path.join(directory, "payload");
  const now = Date.now() + 2 * DAY;
  const holder = await refusingHolder(tempRoot(), "python3", [form === "a path" ? file : `--input=${file}`]);
  const options = (procRoot: string): TempSweepOptions => ({ ...strayOptions(root), scan: undefined, procRoot, now: () => now,
    conversationProtection: () => ({ held: [], ended: new Map([[directory, now - DAY]]) }) });
  const held = await realSweep(options(fixtureProcRoot([holder])!));
  expect(held.errors).toEqual([]);
  expect(held.removed).toEqual([]);
  expect(held.held?.map(row => [row.path, row.reason])).toEqual([[directory, "process_reference"]]);
  expect(fs.readFileSync(file, "utf8")).toBe("kept");
  // Only the holder kept it: without that process the same sweep removes it.
  await exited(holder);
  const released = await realSweep(options(fixtureProcRoot([])!));
  expect(released.removed.map(row => row.path)).toEqual([directory]);
  // A gate's record stays: it is the proof, and never a stray.
  if (kind === "gate") expect(fs.readdirSync(root).filter(name => name.startsWith("delegatus-gate-record-"))).toHaveLength(1);
});

test("the paths a refusing process names never stand in for its working directory", async () => {
  const root = tempRoot();
  const checkout = path.join(root, "checkout"), attempt = path.join(checkout, "data");
  fs.mkdirSync(attempt, { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  const refused = { pid: 4242, namespace: null, stamped: false, uninspectable: "python3", paths: [checkout], references: ["python3", checkout, "data/file"] };
  const scan: ProcessScan = { ownNamespace: null, processes: [refused] };
  // The directory it names is held; its relative argument resolves against nothing.
  expect(attemptProcessReferencesClear(checkout, checkout, scan)).toBeFalse();
  expect(attemptProcessReferencesClear(attempt, attempt, scan)).toBeTrue();
  expect(await warmCheckoutInventory(scan, new RepositoryLinkInventory())).toEqual({ checkouts: 0, incomplete: 0 });
  // The same paths read as a working directory would hold the tree and read the checkout.
  const inspected: ProcessScan = { ownNamespace: null, processes: [{ ...refused, uninspectable: undefined, cwd: checkout }] };
  expect(attemptProcessReferencesClear(attempt, attempt, inspected)).toBeFalse();
  expect(await warmCheckoutInventory(inspected, new RepositoryLinkInventory())).toMatchObject({ checkouts: 1 });
});

test.each(["owned", "stray", "claimed", "emptied"] as const)("a finished interrupted removal is journaled once for its original path (%s)", async kind => {
  const root = tempRoot();
  const directory = strayFixture(root, kind === "stray" ? "rev-replayed" : "llv-replayed");
  const state = tempRoot(), previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = state;
  const now = Date.now() + 2 * DAY;
  const options: TempSweepOptions = { ...strayOptions(root), now: () => now };
  try {
    const lost = async (): Promise<never> => { throw new Error("process lost mid-removal"); };
    const interrupted = await realSweep({ ...options, remove: async (trash, mutationStarted) => {
      // The native remover renames the quarantine to a claim name first.
      if (kind === "claimed") return removeTreeWithinAttemptBudget(trash, mutationStarted, lost as never);
      mutationStarted();
      if (kind === "emptied") fs.rmSync(trash, { recursive: true });
      await lost();
    } });
    recordTempSweep(interrupted);
    expect(interrupted.removed).toEqual([]);
    expect(fs.readdirSync(root).filter(name => name.startsWith(".delegatus-trash-claim-"))).toHaveLength(kind === "claimed" ? 1 : 0);
    // A replay a process still holds removes nothing and writes no row.
    if (kind !== "emptied") {
      const held = await realSweep({ ...options, scan: { ownNamespace: null,
        processes: [{ pid: 4242, namespace: null, stamped: false, paths: [directory] }] } });
      recordTempSweep(held);
      expect(held.removed).toEqual([]);
      expect(fs.existsSync(path.join(state, "temp-sweep-journal.ndjson"))).toBeFalse();
    }
    const resumed = await realSweep(options);
    recordTempSweep(resumed);
    recordTempSweep(await realSweep(options));
    expect(resumed.errors).toEqual([]);
    expect(resumed.trashFinished).toBe(kind === "emptied" ? 0 : 1);
    expect(fs.readdirSync(root)).toEqual([]);
    const lines = fs.readFileSync(path.join(state, "temp-sweep-journal.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(lines.filter(line => line.path === directory)).toEqual([expect.objectContaining({ replay: true, ageHours: null, bytes: resumed.removedBytes })]);
    expect(lines).toHaveLength(1);
    // The fixture's one dependency file alone is 8 KiB.
    if (kind === "emptied") expect(resumed.removedBytes).toBe(0); else expect(resumed.removedBytes).toBeGreaterThanOrEqual(8192);
    expect(resumed.stray).toMatchObject({ removed: kind === "stray" ? 1 : 0 });
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  }
});

test("replay checks a partial native claim for recent writes before resuming removal", async () => {
  const root = tempRoot(), directory = strayFixture(root, "rev-claim-write");
  const state = tempRoot(), previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = state;
  const now = Date.now() + 2 * DAY;
  const options: TempSweepOptions = { ...strayOptions(root), now: () => now };
  try {
    const interruptAfterPartialRemoval = async (trash: string, started: () => void) => removeTreeWithinAttemptBudget(trash, started,
      (async (_exe: string, args: string[]) => {
        fs.unlinkSync(path.join(args[2]!, "file.txt"));
        throw new Error("fixture interrupted after partial native removal");
      }) as never);
    const cut = await realSweep({ ...options, remove: interruptAfterPartialRemoval });
    expect(cut.errors).toHaveLength(1);
    const journal = path.join(root, fs.readdirSync(root).find(name => name.startsWith(".delegatus-sweep-") && name.endsWith(".json"))!);
    const claim = path.join(root, fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-claim-"))!);
    const fresh = path.join(claim, "fresh-write");
    fs.writeFileSync(fresh, "preserve");
    fs.utimesSync(fresh, new Date(now + 1000), new Date(now + 1000));
    const checked: string[] = [];
    const replay = await realSweep({ ...options, now: () => now + 1000,
      eligible: async target => {
        checked.push(target);
        const cutoff = now + 1000 - 3 * HOUR, tree = inspectTree(target, { threshold: cutoff, ignoreRootCtime: true });
        return tree.hold === null && tree.newestMs <= cutoff;
      } });
    expect(checked).toEqual([claim]);
    expect(replay.trashFinished).toBe(0);
    expect(fs.readFileSync(path.join(claim, "fresh-write"), "utf8")).toBe("preserve");
    expect(fs.existsSync(journal)).toBeTrue();
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  }
});

test.each(["owned", "stray"] as const)("a replayed %s removal does not spend this pass's removal budget", async kind => {
  const root = tempRoot(), name = (suffix: string) => `${kind === "stray" ? "rev" : "llv"}-replay-${suffix}`;
  const first = strayFixture(root, name("first")), now = Date.now() + 2 * DAY;
  const budget: Partial<TempSweepOptions> = kind === "stray"
    ? { stray: { maxAgeMs: 12 * HOUR, keep: [], roots: [root], maxRemovals: 1 } } : { maxRemovals: 1 };
  const options: TempSweepOptions = { ...strayOptions(root, budget), now: () => now };
  await realSweep({ ...options, remove: async (_trash, mutationStarted) => { mutationStarted(); throw new Error("lost"); } });
  const second = strayFixture(root, name("second"));
  const report = await realSweep(options);
  expect(report.removed.map(row => [row.path, row.replay ?? false])).toEqual([[first, true], [second, false]]);
});

test("a replayed attempt removal stays with the attempt ledger and adds no sweep row", async () => {
  const scratch = tempRoot(), attempt = aged(scratch, "llv-stage-replayed", 2 * DAY);
  // The clock and both removers are the test's own. On the wall clock, a zero age
  // floor reads a tree written within the same millisecond as young, and then
  // nothing is interrupted and there is nothing to replay.
  const now = Date.now() + DAY;
  const options: TempSweepOptions = { roots: [{ path: scratch, via: "" }], onlyDirectories: [attempt], scan: noProcesses, now: () => now, maxAgeMs: 0, disposable: true };
  const interrupted = await realSweep({ ...options, remove: async (_trash, mutationStarted) => { mutationStarted(); throw new Error("lost"); } });
  expect(interrupted.errors).toEqual([expect.stringContaining("lost")]);
  expect(fs.existsSync(attemptTempJournalPath(attempt))).toBeTrue();
  const walked: string[] = [];
  const replayed = await realSweep({ ...options, measure: async target => { walked.push(target); return 1; },
    remove: async (trash, mutationStarted) => { mutationStarted(); fs.rmSync(trash, { recursive: true }); } });
  expect(replayed.errors).toEqual([]);
  expect(replayed.trashFinished).toBe(1);
  expect(replayed.removed).toEqual([]);
  expect(walked).toEqual([]);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test.each(["outside the directory", "behind a link beside it"])("a replay walks no quarantine a journal places %s", async where => {
  const root = tempRoot(), directory = path.join(root, "llv-planted"), elsewhere = aged(tempRoot(), "someone-else", 2 * DAY);
  const trash = where === "outside the directory" ? elsewhere : path.join(root, ".delegatus-trash-llv-planted-link");
  if (trash !== elsewhere) fs.symlinkSync(elsewhere, trash);
  fs.writeFileSync(path.join(root, ".delegatus-sweep-planted.json"),
    JSON.stringify({ directory, trash, uid: process.getuid?.() ?? 0, identity: "1:1" }));
  const walked: string[] = [];
  const report = await realSweep({ ...strayOptions(root), measure: async target => { walked.push(target); return 1; } });
  expect(walked).toEqual([]);
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(path.join(elsewhere, "file.txt"))).toBeTrue();
});

test.skipIf(process.platform !== "linux")("a refusing daemon naming a temp root this pass does not read still holds every stray", async () => {
  // Another namespace's view: its /tmp is a directory of the test's own, and
  // no root of the pass is its /var/tmp. The policy names no roots, as in production.
  const view = tempRoot(), proc = tempRoot();
  fs.mkdirSync(path.join(view, "tmp"));
  strayFixture(path.join(view, "tmp"), "rev-beside-other-root");
  fs.mkdirSync(path.join(proc, "7", "ns"), { recursive: true });
  fs.symlinkSync("mnt:[7]", path.join(proc, "7", "ns", "mnt"));
  const sweep = (named: string) => sweepStaleTempDirs({
    roots: [{ path: "/tmp", via: view, anchor: { pid: 7, namespace: "mnt:[7]" } }], procRoot: proc, mountPoints: () => [],
    maxAgeMs: DAY, stray: { maxAgeMs: 12 * HOUR, keep: [] },
    scan: { ownNamespace: "mnt:[1]", processes: [{ pid: 4242, namespace: null, stamped: false, uninspectable: "ssh-agent",
      paths: [named], references: ["ssh-agent", "-a", named] }] } });
  const held = await sweep("/var/tmp/agent.sock");
  expect(held.removed).toEqual([]);
  expect(held.held?.map(row => [row.path, row.reason])).toEqual([["/tmp/rev-beside-other-root", "process-scan-unverified"]]);
  expect((await sweep("/run/user/agent.sock")).removed.map(row => row.path)).toEqual(["/tmp/rev-beside-other-root"]);
});

refusalTests("an unknown refusing process that appears after the rename restores the stray", async () => {
  const root = tempRoot();
  const directory = strayFixture(root, "review-late-refusal");
  const refused = { pid: 4242, namespace: null, stamped: false, uninspectable: "python3", paths: [], references: ["python3"] };
  const report = await sweepStaleTempDirs({ ...strayOptions(root), scan: undefined, currentScan: () =>
    fs.readdirSync(root).some(name => name.startsWith(".delegatus-trash-")) ? { ...noProcesses, processes: [refused] } : noProcesses });
  expect(report.removed).toEqual([]);
  expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "process-scan-unverified" })]);
  expect(fs.existsSync(path.join(directory, "file.txt"))).toBeTrue();
  expect(fs.readdirSync(root).filter(name => name.startsWith("."))).toEqual([]);
});

test.skipIf(process.platform !== "linux")("the scan records a refused process only when it can still hold something of this user", () => {
  const proc = tempRoot();
  const refused = (pid: number, state: string, comm: string) => {
    const base = path.join(proc, String(pid));
    fs.mkdirSync(path.join(base, "ns"), { recursive: true });
    fs.writeFileSync(path.join(base, "stat"), `${pid} (${comm}) ${state} 1 1 1 0\n`);
    fs.writeFileSync(path.join(base, "comm"), `${comm}\n`);
    fs.writeFileSync(path.join(base, "cmdline"), `${comm}\0/tmp/named-by-${pid}\0`);
  };
  refused(11, "S", "odd (name) Z");
  refused(12, "Z", "zombie");
  fs.mkdirSync(path.join(proc, "13", "ns"), { recursive: true }); // exited: no links at all
  const readlink = fs.readlinkSync;
  const spy = spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, options?: never) => {
    const match = /\/(11|12)\/ns\/mnt$/.exec(String(file));
    if (match) throw Object.assign(new Error("refused"), { code: "EACCES" });
    return readlink(file, options);
  }) as typeof fs.readlinkSync);
  try {
    expect(scanProcesses(proc).processes).toEqual([{ pid: 11, namespace: null, stamped: false, uninspectable: "odd (name) Z",
      paths: ["/tmp/named-by-11"], references: ["odd (name) Z", "/tmp/named-by-11"] }]);
    // Another user's process cannot work inside a private tree of this one.
    const uid = spyOn(process, "getuid").mockReturnValue((process.getuid!() + 1) as never);
    try { expect(scanProcesses(proc).processes).toEqual([]); } finally { uid.mockRestore(); }
  } finally { spy.mockRestore(); }
});

/** Mountinfo of a fake namespace layout: the stray root's filesystem is
 * device 0:77, and a container process in namespace mnt:[2] sees part or all
 * of it at another destination. */
function aliasedNamespace(root: string, containerMount: { root: string; point: string }, processPath: string) {
  const proc = tempRoot();
  fs.mkdirSync(path.join(proc, "self"));
  fs.writeFileSync(path.join(proc, "self", "mountinfo"), `21 1 0:77 / ${root} rw,relatime - tmpfs tmpfs rw\n`);
  fs.mkdirSync(path.join(proc, "4242"));
  fs.writeFileSync(path.join(proc, "4242", "mountinfo"), [
    "30 29 0:12 / / rw - overlay overlay rw",
    `31 30 0:77 ${containerMount.root} ${containerMount.point} rw - tmpfs tmpfs rw`,
  ].join("\n") + "\n");
  const scan: ProcessScan = { ownNamespace: "mnt:[1]", processes: [
    { pid: 4242, namespace: "mnt:[2]", stamped: false, cwd: processPath, paths: [processPath] },
  ] };
  return { proc, scan };
}

test.each([
  { layout: "a container mounts the stray itself at /work", mount: { root: "/rev-aliased", point: "/work" }, using: "/work/src", held: true },
  { layout: "a container mounts a subdirectory of the stray", mount: { root: "/rev-aliased/node_modules", point: "/deps" }, using: "/deps/pkg/index.js", held: true },
  { layout: "a container mounts the whole root and works inside the stray", mount: { root: "/", point: "/host-tmp" }, using: "/host-tmp/rev-aliased/file.txt", held: true },
  { layout: "a container mounts the whole root and works elsewhere", mount: { root: "/", point: "/host-tmp" }, using: "/host-tmp/another-tree", held: false },
])("aliased container mount: $layout", async ({ mount, using, held }) => {
  const root = tempRoot();
  const directory = strayFixture(root, "rev-aliased");
  const { proc, scan } = aliasedNamespace(root, mount, using);
  expect(aliasedReferenceHold(directory, "", scan, proc)).toBe(held);
  const report = await sweepStaleTempDirs(strayOptions(root, { scan, procRoot: proc }));
  expect(fs.existsSync(directory)).toBe(held);
  if (held) expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "container_reference" })]);
  else expect(report.removed.map(row => row.path)).toEqual([directory]);
});

test("the alias rule also holds an owned tree a container reaches through a bind mount", async () => {
  const root = tempRoot();
  const directory = aged(root, "llv-owned-aliased", 2 * DAY);
  const { proc, scan } = aliasedNamespace(root, { root: "/llv-owned-aliased", point: "/work" }, "/work");
  const report = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan, procRoot: proc, maxAgeMs: DAY });
  expect(report.removed).toEqual([]);
  expect(report.held).toEqual([expect.objectContaining({ path: directory, reason: "container_reference" })]);
});

test.each([false, true])("an interrupted stray removal is finished by a later pass under the stray proof (partial=%s)", async partial => {
  const root = tempRoot();
  const directory = strayFixture(root, "llv5cea-interrupted");
  const interrupted = await sweepStaleTempDirs({ ...strayOptions(root), remove: async (target, mutationStarted) => {
    mutationStarted();
    if (partial) fs.rmSync(path.join(target, "file.txt"));
    throw new Error("process lost mid-removal");
  } });
  expect(interrupted.removed).toEqual([]);
  expect(interrupted.errors).toHaveLength(1);
  const journal = fs.readdirSync(root).find(name => name.startsWith(".delegatus-sweep-"))!;
  expect(JSON.parse(fs.readFileSync(path.join(root, journal), "utf8"))).toMatchObject({ directory, stray: true });
  expect(fs.existsSync(directory)).toBeFalse();
  // A pass without the stray policy does not replay a stray's intent.
  const off = await sweepStaleTempDirs({ roots: [{ path: root, via: "" }], scan: noProcesses, maxAgeMs: DAY });
  expect(off.trashFinished).toBe(0);
  const trash = path.join(root, fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"))!);
  if (partial) {
    // The partial removal wrote the quarantined root: it is young again, so
    // the replay waits, keeping the trash and its intent, until it ages.
    const waited = await sweepStaleTempDirs(strayOptions(root));
    expect(waited.trashFinished).toBe(0);
    expect(fs.existsSync(path.join(trash, "node_modules", "pkg", "index.js"))).toBeTrue();
    expect(fs.existsSync(path.join(root, journal))).toBeTrue();
    fs.utimesSync(trash, new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
  }
  const resumed = await sweepStaleTempDirs(strayOptions(root));
  expect(resumed.trashFinished).toBe(1);
  expect(fs.readdirSync(root)).toEqual([]);
});

test("a stray holder found after the rename restores the tree", async () => {
  const root = tempRoot();
  const directory = strayFixture(root, "review-late-holder");
  const report = await sweepStaleTempDirs({ ...strayOptions(root), scan: undefined, currentScan: () => {
    const trash = fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"));
    return trash ? { ownNamespace: null, processes: [{ pid: 42, namespace: null, stamped: false, paths: [path.join(root, trash, "file.txt")] }] } : noProcesses;
  } });
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(path.join(directory, "file.txt"))).toBeTrue();
  expect(fs.readdirSync(root).filter(name => name.startsWith("."))).toEqual([]);
});

test("an agent's recorded tree is named in the ledger, goes first and keeps the bound", async () => {
  const root = tempRoot();
  const recorded = strayFixture(root, "rev-recorded", 13 * HOUR);
  const older = strayFixture(root, "rev-older", 3 * DAY);
  const at = "2026-11-26T00:00:00.000Z";
  const rows = observeTempProvenance({ ownNamespace: "mnt:[1]", processes: [
    { pid: 7, namespace: "mnt:[1]", stamped: true, cwd: path.join(recorded, "node_modules"), paths: [path.join(recorded, "node_modules")] },
    { pid: 8, namespace: "mnt:[1]", stamped: false, cwd: older, paths: [older] },
    { pid: 9, namespace: "mnt:[1]", stamped: true, cwd: root, paths: [], references: ["bun", "test", path.join(root, ".X11-unix", "X0")] },
  ] }, [{ path: root, via: "" }], at, { uid: process.getuid?.() ?? null, strayRoots: [root] });
  expect(rows).toEqual([{ root, namespace: "mnt:[1]", name: "rev-recorded", identity: provenanceIdentity(fs.lstatSync(recorded)),
    firstSeenAt: at, lastSeenAt: at, evidence: "cwd" }] satisfies TempProvenanceRow[]);
  const scan: ProcessScan = { ownNamespace: "mnt:[1]", processes: [] };
  const first = await sweepStaleTempDirs(strayOptions(root, { scan, stray: { maxAgeMs: 12 * HOUR, keep: [], roots: [root], maxRemovals: 1, provenance: rows } }));
  expect(first.removed).toEqual([expect.objectContaining({ path: recorded, provenance: "agent-ledger",
    proof: expect.objectContaining({ ledger: { firstSeenAt: at, lastSeenAt: at, evidence: "cwd" } }) })]);
  expect(first.stray).toMatchObject({ removed: 1, agentLedger: 1, deferred: 1 });
  expect(fs.existsSync(older)).toBeTrue();
  // A row for another tree under the same name proves nothing, even when the
  // filesystem hands the new directory the removed one's inode number.
  await Bun.sleep(5);
  fs.mkdirSync(recorded); fs.chmodSync(recorded, 0o700);
  fs.utimesSync(recorded, new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
  const second = await sweepStaleTempDirs(strayOptions(root, { scan, stray: { maxAgeMs: 12 * HOUR, keep: [], roots: [root], provenance: rows } }));
  expect(second.removed.map(row => [path.basename(row.path), row.provenance]).sort()).toEqual([["rev-older", "age-liveness"], ["rev-recorded", "age-liveness"]]);
});

test("a stray removal is journaled with its bytes and proof", async () => {
  const root = tempRoot();
  strayFixture(root, "verify-journaled");
  const report = await sweepStaleTempDirs(strayOptions(root));
  recordTempSweep(report);
  const { statePath } = await import("@/lib/configDir");
  const lines = fs.readFileSync(statePath("temp-sweep-journal.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ path: path.join(root, "verify-journaled"), kind: "stray", provenance: "age-liveness",
    bytes: report.removed[0]!.bytes, proof: expect.objectContaining({ mode: "700" }) });
});

/* Running containers. Docker's inventory is the port: a container process of
 * another user shows the process scan nothing, so its mounts are the proof. */
const mountOf = (source: string, destination = "/data") => async () => [{ source, destination }];
/** A sweep two days on, with the registry proof a detached agent tree needs. */
const containerSweep = (root: string, directory: string, extra: Partial<TempSweepOptions>) => {
  const now = Date.now() + 2 * DAY;
  return realSweep({ ...strayOptions(root), now: () => now,
    conversationProtection: () => ({ held: [], ended: new Map([[directory, now - DAY]]) }), ...extra });
};
const CONTAINER_INVENTORIES = {
  "names the tree": { mounts: (directory: string) => mountOf(directory), reason: "container_reference" },
  "names a subdirectory": { mounts: (directory: string) => mountOf(path.join(directory, "data")), reason: "container_reference" },
  "is incomplete": { mounts: () => async () => null, reason: "container_inventory_unknown" },
  "cannot be read": { mounts: () => async () => { throw new Error("daemon unreachable"); }, reason: "container_inventory_unknown" },
} as const;

test.skipIf(process.platform !== "linux").each((["stray", "agent", "gate"] as const).flatMap(kind =>
  (Object.keys(CONTAINER_INVENTORIES) as (keyof typeof CONTAINER_INVENTORIES)[]).map(inventory => [kind, inventory] as const)),
)("a %s tree stays while the container inventory %s", async (kind, inventory) => {
  const root = tempRoot(), directory = classFixture(root, kind), { mounts, reason } = CONTAINER_INVENTORIES[inventory];
  fs.mkdirSync(path.join(directory, "data"));
  const renames = spyOn(fs, "renameSync");
  try {
    const held = await containerSweep(root, directory, { containerMounts: mounts(directory) });
    // Held ahead of quarantine: the tree was never moved.
    expect(renames.mock.calls.filter(call => String(call[0]) === directory)).toEqual([]);
    expect(held.removed).toEqual([]);
    expect(held.held?.map(row => [row.path, row.reason])).toEqual([[directory, reason]]);
    expect(held.errors).toEqual(reason === "container_reference" ? [] : [expect.stringContaining("container inventory unreadable")]);
    expect(tempSweepStatus(held)?.summary).toContain("held 1 by safety checks");
  } finally { renames.mockRestore(); }
  expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("kept");
  // Only the inventory kept it.
  expect((await containerSweep(root, directory, {})).removed.map(row => row.path)).toEqual([directory]);
});

test.skipIf(process.platform !== "linux").each((["stray", "agent", "gate"] as const).flatMap(kind =>
  (["the original name", "the quarantine name", "nothing readable"] as const).map(answer => [kind, answer] as const)),
)("a %s tree is restored when the inventory read after quarantine answers with %s", async (kind, answer) => {
  const root = tempRoot(), directory = classFixture(root, kind);
  let reads = 0;
  const report = await containerSweep(root, directory, { containerMounts: async () => {
    if (++reads === 1) return [];
    const trash = fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"))!;
    expect(fs.existsSync(directory)).toBeFalse();
    if (answer === "nothing readable") throw new Error("daemon unreachable");
    return [{ source: answer === "the original name" ? directory : path.join(root, trash), destination: "/data" }];
  } });
  expect(reads).toBe(2);
  expect(report.removed).toEqual([]);
  expect(report.held?.map(row => [row.path, row.reason])).toEqual([[directory, answer === "nothing readable" ? "container_inventory_unknown" : "container_reference"]]);
  expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("kept");
  expect(fs.readdirSync(root).filter(name => name.startsWith(".delegatus-trash-") || name.startsWith(".delegatus-sweep-"))).toEqual([]);
});

test.skipIf(process.platform !== "linux").each(["stray", "agent", "gate"] as const)(
  "an interrupted %s removal waits while a container mounts the tree", async kind => {
    const root = tempRoot(), directory = classFixture(root, kind);
    const interrupted = await containerSweep(root, directory, { remove: async (_trash, mutationStarted) => { mutationStarted(); throw new Error("lost"); } });
    expect(interrupted.errors).toEqual([expect.stringContaining("lost")]);
    const trash = path.join(root, fs.readdirSync(root).find(name => name.startsWith(".delegatus-trash-"))!);
    // The mount still names the path the container was started with.
    const held = await containerSweep(root, directory, { containerMounts: mountOf(directory) });
    expect(held.trashFinished).toBe(0);
    expect(held.held?.map(row => [row.path, row.reason])).toEqual([[directory, "container_reference"]]);
    expect(fs.readFileSync(path.join(trash, "payload"), "utf8")).toBe("kept");
    expect((await containerSweep(root, directory, {})).trashFinished).toBe(1);
    expect(fs.existsSync(trash)).toBeFalse();
  },
);

test.each([
  { layout: "the filesystem root at its own path", source: () => "/", destination: () => "/", held: false },
  { layout: "an ancestor at its own path", source: (root: string) => path.dirname(root), destination: (root: string) => path.dirname(root), held: false },
  { layout: "the temp root at its own path", source: (root: string) => root, destination: (root: string) => root, held: false },
  { layout: "a neighbour of the tree", source: (root: string) => path.join(root, "rev-other"), destination: () => "/data", held: false },
  { layout: "the temp root at another path", source: (root: string) => root, destination: () => "/host-tmp", held: true },
])("a container that mounts $layout holds a stray: $held", async ({ source, destination, held }) => {
  const root = tempRoot(), directory = strayFixture(root, "rev-ancestor");
  const report = await sweepStaleTempDirs(strayOptions(root, { containerMounts: mountOf(source(root), destination(root)) }));
  expect(report.removed.map(row => row.path)).toEqual(held ? [] : [directory]);
  expect(report.held?.map(row => row.reason)).toEqual(held ? ["container_reference"] : []);
  expect(fs.existsSync(directory)).toBe(held);
});

test("an unreadable inventory is asked once in a pass, and again by the next", async () => {
  const root = tempRoot(), trees = ["rev-first", "rev-second"].map(name => strayFixture(root, name));
  let reads = 0;
  const options = strayOptions(root, { containerMounts: async () => { if (++reads === 1) throw new Error("daemon hung"); return []; } });
  const held = await sweepStaleTempDirs(options);
  expect(reads).toBe(1);
  expect(held.held?.map(row => row.reason)).toEqual(["container_inventory_unknown", "container_inventory_unknown"]);
  expect(held.errors).toEqual([expect.stringContaining("daemon hung")]);
  expect((await sweepStaleTempDirs(options)).removed.map(row => row.path).sort()).toEqual(trees);
});

test("a stray in another namespace is matched by the path the host gives it", async () => {
  const view = tempRoot(), proc = tempRoot();
  fs.mkdirSync(path.join(view, "tmp"));
  const directory = strayFixture(path.join(view, "tmp"), "rev-host-path");
  fs.mkdirSync(path.join(proc, "7", "ns"), { recursive: true });
  fs.symlinkSync("mnt:[7]", path.join(proc, "7", "ns", "mnt"));
  const sweep = (containerMounts: TempSweepOptions["containerMounts"]) => sweepStaleTempDirs({
    roots: [{ path: "/tmp", via: view, anchor: { pid: 7, namespace: "mnt:[7]" } }], procRoot: proc, mountPoints: () => [],
    maxAgeMs: DAY, stray: { maxAgeMs: 12 * HOUR, keep: [] }, scan: noProcesses, containerMounts });
  const held = await sweep(mountOf("/tmp/rev-host-path/file.txt"));
  expect(held.held?.map(row => [row.path, row.reason])).toEqual([["/tmp/rev-host-path", "container_reference"]]);
  expect(fs.existsSync(directory)).toBeTrue();
  expect((await sweep(noContainers)).removed.map(row => row.path)).toEqual(["/tmp/rev-host-path"]);
});

test.skipIf(process.platform !== "linux").each(["reports a mount of the stray", "fails"] as const)(
  "the production sweep asks Docker itself and keeps the stray when it %s", async answer => {
    const root = tempRoot(), directory = strayFixture(root, "rev-docker-asked"), bin = tempRoot();
    const row = JSON.stringify({ Id: "111111111111", Mounts: [{ Type: "bind", Source: directory, Destination: "/data" }] });
    fs.writeFileSync(path.join(bin, "docker"), answer === "fails" ? "#!/bin/sh\nexit 1\n"
      : `#!/bin/sh\nif [ "$1" = ps ]; then echo 111111111111; else echo '${row}'; fi\n`, { mode: 0o700 });
    const previous = process.env.PATH;
    process.env.PATH = bin + path.delimiter + (previous ?? "");
    try {
      const report = await productionSweep(strayOptions(root, { now: () => Date.now() + 2 * DAY }));
      expect(report.removed).toEqual([]);
      expect(report.held?.map(held => held.reason)).toEqual([answer === "fails" ? "container_inventory_unknown" : "container_reference"]);
      expect(fs.existsSync(path.join(directory, "file.txt"))).toBeTrue();
    } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
  },
);

/* A path inside a ':'-joined value. Real processes, read by the production scan:
 * each one's only reference to the stray is the value under test. */
const JOINED_REFERENCES = [
  { form: "PATH, first", name: "rev-joined", env: (tree: string) => `${tree}:/usr/bin:/bin` },
  { form: "PATH, in the middle", name: "rev-joined", env: (tree: string) => `/usr/bin:${tree}:/bin` },
  { form: "PATH, last", name: "rev-joined", env: (tree: string) => `/usr/bin:/bin:${tree}` },
  { form: "PATH, a name with a space", name: "rev joined", env: (tree: string) => `/usr/bin:${tree}:/bin` },
  { form: "a volume argument", name: "rev-joined", argument: (tree: string) => `${tree}:/data` },
  { form: "a volume flag", name: "rev-joined", argument: (tree: string) => `--volume=${tree}:/data:ro` },
  { form: "a shell command", name: "rev-joined", argument: (tree: string) => `docker run -v ${tree}:/data image` },
];

test.skipIf(process.platform !== "linux").each(JOINED_REFERENCES)(
  "a process whose only reference is $form keeps the stray", async ({ name, env, argument }) => {
    const root = tempRoot(), directory = strayFixture(root, name);
    const holder = spawn("python3", ["-I", "-c", "import time; time.sleep(60)", ...(argument ? [argument(directory)] : [])],
      { cwd: tempRoot(), stdio: "ignore", env: { NODE_ENV: "test", PATH: env ? env(directory) : "/usr/bin" } });
    children.push(holder);
    await once(holder, "spawn");
    const options = (procRoot: string) => ({ ...strayOptions(root), scan: undefined, procRoot });
    const held = await sweepStaleTempDirs(options(fixtureProcRoot([holder])!));
    expect(held.errors).toEqual([]);
    expect(held.removed).toEqual([]);
    expect(held.held?.map(row => [row.path, row.reason])).toEqual([[directory, "process_reference"]]);
    expect(fs.readFileSync(path.join(directory, "file.txt"), "utf8")).toBe("export");
    await exited(holder);
    expect((await sweepStaleTempDirs(options(fixtureProcRoot([])!))).removed.map(row => row.path)).toEqual([directory]);
  },
);

test("a temp sweep asked to pause stops before the next candidate and keeps what it had removed", async () => {
  const root = tempRoot();
  const first = aged(root, "llv-pause-a", 3 * DAY), second = aged(root, "llv-pause-b", 2 * DAY);
  let pressured = false;
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] },
    checkpoint: () => pressured,
    remove: async directory => { await fs.promises.rm(directory, { recursive: true }); pressured = true; } });
  expect(report.paused).toBeTrue();
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual([first]);
  expect(fs.existsSync(first)).toBeFalse();
  expect(fs.readFileSync(path.join(second, "file.txt"), "utf8")).toBe("export");
});

test("a temp sweep asked to pause inside its walk removes nothing on partial evidence", async () => {
  const root = tempRoot();
  const candidate = aged(root, "llv-pause-walk", 3 * DAY);
  // The pause arrives while the candidate's own tree is being measured.
  let reads = 0;
  const original = fs.promises.opendir.bind(fs.promises);
  const opendir = spyOn(fs.promises, "opendir");
  opendir.mockImplementation(((directory: fs.PathLike, ...args: unknown[]) => {
    if (String(directory).startsWith(candidate)) reads++;
    return (original as (...input: unknown[]) => unknown)(directory, ...args);
  }) as typeof fs.promises.opendir);
  try {
    const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] },
      checkpoint: () => reads > 0 });
    expect(report.paused).toBeTrue();
    expect(report.removed).toEqual([]);
    expect(report.errors).toEqual([]);
    expect(reads).toBe(1);
  } finally { opendir.mockRestore(); }
  expect(fs.existsSync(path.join(candidate, "node_modules/pkg/index.js"))).toBeTrue();
});

test("a tree's bytes are what its removal frees: a file another tree still links counts nowhere, one linked only inside counts once", async () => {
  const root = tempRoot(), outside = tempRoot(), directory = path.join(root, "llv-export-linked");
  fs.mkdirSync(path.join(directory, "nested"), { recursive: true });
  const size = 512 * 1024;
  fs.writeFileSync(path.join(outside, "package.bin"), Buffer.alloc(size, 1));
  fs.linkSync(path.join(outside, "package.bin"), path.join(directory, "package.bin"));
  fs.writeFileSync(path.join(directory, "own.bin"), Buffer.alloc(size, 1));
  fs.linkSync(path.join(directory, "own.bin"), path.join(directory, "nested", "own-again.bin"));
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] },
    now: () => Date.now() + 2 * DAY });
  expect(report.removed.map(row => path.basename(row.path))).toEqual(["llv-export-linked"]);
  expect(report.removedBytes).toBeGreaterThanOrEqual(size);
  expect(report.removedBytes).toBeLessThan(size * 1.5);
  expect(fs.readFileSync(path.join(outside, "package.bin"))).toHaveLength(size);
});

const progressFile = (state: string) => path.join(state, "maintenance", "temp-progress.jsonl");

test("a slice that used its turn is continued by the next helper, and the pass reports every candidate once", async () => {
  const root = tempRoot(), state = tempRoot(), scan: ProcessScan = { ownNamespace: null, processes: [] };
  for (const name of ["llv-a", "llv-b", "llv-c"]) aged(root, name, 2 * DAY);
  aged(root, "llv-young", HOUR);
  const pinned = aged(root, "llv-pinned", 2 * DAY);
  fs.writeFileSync(path.join(pinned, ".delegatus-keep"), "");
  const now = Date.now(), decided: string[] = [];
  let report: Awaited<ReturnType<typeof sweepStaleTempDirs>>, slices = 0;
  do {
    const progress = openTempSweepProgress(progressFile(state), "on", now + slices * 60_000);
    report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: root, via: "" }], scan, progress, sliceMs: 0,
      inspect: (directory, options) => { if (!options?.ignoreRootCtime && !decided.includes(directory)) decided.push(directory); return inspectByMtime(directory, options); } });
    if (report.paused) { expect(report.continues).toBeTrue(); progress.recorded(); } else progress.clear();
  } while (report.paused && ++slices < 10);
  expect(slices).toBe(4);
  expect(decided).toHaveLength(5);
  expect(report.removed.map(row => path.basename(row.path)).sort()).toEqual(["llv-a", "llv-b", "llv-c"]);
  expect(report.kept).toMatchObject({ young: 1, worktree: 1, deferred: 0 });
  expect(report.held).toEqual([expect.objectContaining({ reason: "pinned" })]);
  expect(fs.readdirSync(root).sort()).toEqual(["llv-pinned", "llv-young"]);
  expect(fs.existsSync(progressFile(state))).toBeFalse();
});

test("helpers killed on one tree resume after what they finished, then leave that tree for the next pass", async () => {
  const root = tempRoot(), state = tempRoot(), file = progressFile(state);
  for (const name of ["llv-a", "llv-b", "llv-c"]) aged(root, name, 2 * DAY);
  const script = path.join(state, "slice.ts");
  fs.writeFileSync(script, `import { sweepStaleTempDirs, inspectTree } from ${JSON.stringify(path.join(import.meta.dir, "tempSweep.ts"))};
    import { openTempSweepProgress } from ${JSON.stringify(path.join(import.meta.dir, "tempSweepProgress.ts"))};
    const progress = openTempSweepProgress(${JSON.stringify(file)}, "on", Date.now());
    const report = await sweepStaleTempDirs({ maxAgeMs: ${DAY}, roots: [{ path: ${JSON.stringify(root)}, via: "" }], scan: { ownNamespace: null, processes: [] }, progress,
      containerMounts: async () => [], now: () => Date.now() + ${2 * DAY},
      inspect: (directory, options) => { console.error("inspect " + directory); if (directory.endsWith("llv-b")) process.kill(process.pid, "SIGKILL"); return inspectTree(directory, options); } });
    console.log(JSON.stringify({ removed: report.removed.map(row => row.path), unrecorded: progress.unrecorded.map(row => row.path), kept: report.kept }));`);
  const slice = async () => {
    const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code: await child.exited, out, inspected: (name: string) => error.includes(`inspect ${path.join(root, name)}`) };
  };
  const first = await slice(), second = await slice(), third = await slice();
  expect([first.code === 0, second.code === 0, third.code]).toEqual([false, false, 0]);
  expect(fs.readdirSync(root)).toEqual(["llv-b"]);
  // What the first helper removed is neither walked nor lost by the next ones.
  expect([second.inspected("llv-a"), third.inspected("llv-b"), third.inspected("llv-c")]).toEqual([false, false, true]);
  const report = JSON.parse(third.out.trim().split("\n").at(-1)!);
  expect(report.removed.map((entry: string) => path.basename(entry))).toEqual(["llv-a", "llv-c"]);
  expect(report.unrecorded.map((entry: string) => path.basename(entry))).toEqual(["llv-a"]);
  expect(report.kept).toMatchObject({ deferred: 1 });
}, 60_000);

test("a sweep's saved position is dropped when it is hours old, belongs to another policy or is torn", () => {
  const state = tempRoot(), file = progressFile(state), now = Date.now();
  const share = { removed: [], removedBytes: 0, kept: { young: 1 }, keptBytes: {}, held: [], errors: [] } as never;
  const open = (policy = "on", at = now) => openTempSweepProgress(file, policy, at);
  open().finish("1:1", share);
  fs.appendFileSync(file, '{"done":"1:2","sha');
  expect([...open().done.keys()]).toEqual(["1:1"]);
  open().finish("1:3", share);
  expect([...open().done.keys()]).toEqual(["1:1", "1:3"]);
  expect(open("dry-run").done.size).toBe(0);
  open().finish("1:4", share);
  expect(open("on", now + 7 * HOUR).done.size).toBe(0);
  fs.writeFileSync(file, "not a header\n");
  expect(open().done.size).toBe(0);
});

test("a paused, failed or budgeted sweep goes on within minutes and a finished one waits its hour", async () => {
  stopTempSweep();
  const kept = { young: 0, inUse: 0, worktree: 0, deferred: 0 };
  const replies = [async () => ({ paused: true, removed: [], kept }), async () => { throw new Error("temp sweep exceeded its 768 MiB memory cap"); },
    async () => ({ removed: [{}], kept: { ...kept, deferred: 4 } }), async () => ({ removed: [], kept: { ...kept, deferred: 4 } }), async () => ({ removed: [{}], kept })];
  const callbacks: (() => void)[] = [], delays: number[] = [];
  let call = 0;
  startTempSweep({ firstDelayMs: 1, intervalMs: HOUR, sweep: () => replies[call++]!(),
    schedule: (callback, delay) => { callbacks.push(callback); delays.push(delay); return { unref() {} } as ReturnType<typeof setTimeout>; } });
  for (let index = 0; index < replies.length; index++) { callbacks[index]!(); await new Promise(resolve => setImmediate(resolve)); }
  stopTempSweep();
  expect(delays).toEqual([1, 5_000, 60_000, 300_000, HOUR, HOUR]);
});

test("an installation-sized temp sweep over hundreds of hard-linked retained checkouts finishes in successive slices under the helper's memory cap", async () => {
  // 300 retained checkouts share a package store by hard links, the way
  // dependency installs leave them; 40 expired exports link into it too.
  const root = tempRoot(), retained = tempRoot(), store = path.join(retained, "store");
  fs.mkdirSync(store);
  for (let index = 0; index < 200; index++) fs.writeFileSync(path.join(store, `f-${index}.js`), "x".repeat(4096));
  const checkouts: string[] = [];
  for (let index = 0; index < 300; index++) {
    const checkout = path.join(retained, `checkout-${index}`);
    fs.mkdirSync(path.join(checkout, "node_modules"), { recursive: true }); fs.mkdirSync(path.join(checkout, "src"));
    for (let file = 0; file < 200; file++) fs.linkSync(path.join(store, `f-${file}.js`), path.join(checkout, "node_modules", `f-${file}.js`));
    for (let file = 0; file < 30; file++) fs.writeFileSync(path.join(checkout, "src", `s-${file}.ts`), `export const value = ${file};`);
    checkouts.push(checkout);
  }
  for (let index = 0; index < 40; index++) {
    const directory = path.join(root, `llv-export-${index}`);
    fs.mkdirSync(path.join(directory, "node_modules"), { recursive: true });
    for (let file = 0; file < 50; file++) fs.linkSync(path.join(store, `f-${file}.js`), path.join(directory, "node_modules", `f-${file}.js`));
    fs.writeFileSync(path.join(directory, "file.txt"), "export");
  }
  // Each pass runs as production runs it: its own helper process, the real
  // measure, eight removals a slice, until no expired export is left.
  const script = path.join(retained, "slice.ts"), list = path.join(retained, "checkouts.json");
  fs.writeFileSync(list, JSON.stringify(checkouts));
  fs.writeFileSync(script, `import fs from "node:fs";
    import { sweepStaleTempDirs } from ${JSON.stringify(path.join(import.meta.dir, "tempSweep.ts"))};
    const [root, list] = process.argv.slice(2);
    const checkouts = JSON.parse(fs.readFileSync(list, "utf8"));
    const report = await sweepStaleTempDirs({ maxAgeMs: 86_400_000, roots: [{ path: root, via: "" }], scan: { ownNamespace: null, processes: [] },
      worktrees: checkouts, accountedWorktrees: checkouts, maxRemovals: 8, containerMounts: async () => [],
      // Directory change times cannot be set back; the sweep reads them three days on.
      now: () => Date.now() + 3 * 86_400_000 });
    console.log(JSON.stringify({ removed: report.removed.length, kept: report.kept, held: (report.held ?? []).slice(0, 3).map(row => row.reason),
      errors: report.errors, peakRss: Number(/^VmHWM:\\s+(\\d+) kB/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1] ?? process.resourceUsage().maxRSS) * 1024 }));`);
  const slices: { removed: number; kept: { deferred: number }; errors: string[]; peakRss: number }[] = [];
  for (let slice = 0; slice < 10; slice++) {
    const child = Bun.spawn([process.execPath, script, root, list], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0);
    slices.push(JSON.parse(out.trim().split("\n").at(-1)!));
    if (!slices.at(-1)!.kept.deferred) break;
  }
  const result = { slices: slices.length, removed: slices.reduce((sum, row) => sum + row.removed, 0), peakRss: Math.max(...slices.map(row => row.peakRss)) };
  console.log(`temp sweep, installation-sized: ${JSON.stringify(result)} ${JSON.stringify(slices)}`);
  expect(slices.flatMap(row => row.errors)).toEqual([]);
  expect(result).toMatchObject({ slices: 5, removed: 40 });
  expect(fs.readdirSync(root)).toEqual([]);
  expect(checkouts.every(checkout => fs.existsSync(path.join(checkout, "node_modules", "f-0.js")))).toBeTrue();
  expect(result.peakRss).toBeLessThan(SWEEP_RSS_CAP_BYTES);
}, 240_000);

test.skipIf(process.platform !== "linux")("a sweep removes two wide stale trees under the helper RSS cap", async () => {
  const root = tempRoot();
  // Each tree fits the per-tree inspection policy. Long shared prefixes make
  // a queue of fully expanded paths and redundant snapshots expensive.
  for (const name of ["llv-wide-a", "llv-wide-b"]) {
    const directory = path.join(root, name, "p".repeat(220));
    fs.mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 190_000; index++) fs.writeFileSync(path.join(directory, `file-${index}`), "");
  }
  const script = path.join(tempRoot(), "wide.ts");
  fs.writeFileSync(script, `
    import { sweepStaleTempDirs } from ${JSON.stringify(path.join(import.meta.dir, "tempSweep.ts"))};
    const report = await sweepStaleTempDirs({ roots: [{ path: process.argv[2], via: "" }],
      now: () => Date.UTC(2035, 0), maxAgeMs: 86400000, scan: { processes: [], ownNamespace: null },
      containerMounts: async () => [] });
    console.log(JSON.stringify({ removed: report.removed.length, errors: report.errors,
      peakRss: process.resourceUsage().maxRSS * 1024 }));`);
  const child = Bun.spawn([process.execPath, script, root], { stdout: "pipe", stderr: "pipe" });
  const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, error).toBe(0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!);
  console.log("Wide temp sweep", result);
  expect(result).toMatchObject({ removed: 2, errors: [] });
  expect(result.peakRss).toBeGreaterThan(0);
  expect(result.peakRss).toBeLessThan(SWEEP_RSS_CAP_BYTES);
  expect(fs.readdirSync(root)).toEqual([]);
}, 240_000);
