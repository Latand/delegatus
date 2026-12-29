import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { antigravityChildEnv } from "@/lib/runtime/antigravityAcpHost";
import { AgentRegistry, failedUnstagedLaunchSetup } from "./registry";
import { beginLegacySpawnFixture, structuredHostFixture } from "./registryTestFixtures";
import { captureSetupScope, type SetupScope } from "./setupTreeProof";

const linux = test.skipIf(process.platform !== "linux");
const at = Date.parse("2026-01-01T00:00:00Z");
const uid = process.getuid?.() ?? 0;
const manager = `/user.slice/user-${uid}.slice/user@${uid}.service`;
const unit = "delegatus-agent-antigravity-123456abcdef.scope";
const group = manager + "/delegatus.slice/delegatus-agents.slice/delegatus-agents-work.slice/" + unit;
const mount = "/sys/fs/cgroup";
const waiter = captureProcessIdentity(5_000_001, undefined, "5000001:1");
const native = captureProcessIdentity(5_000_002, undefined, "5000002:2");
let directory: string;
let registry: AgentRegistry;
let restore: () => void;
let events: string;
let onRead: (() => void) | undefined;
let kernelStat: string;

function open() {
  return new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined,
    { sqliteMode: "sqlite", now: () => at });
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "setup-proof-"));
  registry = open();
  events = directory + group + "/cgroup.events";
  fs.mkdirSync(path.dirname(events), { recursive: true });
  fs.writeFileSync(events, "populated 0\nfrozen 0\n");
  onRead = undefined;
  kernelStat = `btime ${at / 1000 + 60}\n`;
  const files: {
    readFile(file: string, encoding: "utf8"): Promise<string>;
    stat(file: string, options: { bigint: true }): Promise<fs.BigIntStats>;
    readdir(file: string): Promise<string[]>;
  } = fs.promises;
  const read = files.readFile.bind(files);
  const stat = files.stat.bind(files);
  const list = files.readdir.bind(files);
  const resolve = (file: string) => typeof file === "string" && file.startsWith(mount + "/")
    ? directory + file.slice(mount.length) : file;
  const readSpy = spyOn(files, "readFile").mockImplementation(async (file, encoding) => {
    if (file === mount + group + "/cgroup.events") onRead?.();
    if (/^\/proc\/\d+\/cgroup$/.test(file)) return "0::" + group + "/agent\n";
    return read(resolve(file), encoding);
  });
  const statSpy = spyOn(files, "stat").mockImplementation((file, options) => stat(resolve(file), options));
  const listSpy = spyOn(files, "readdir").mockImplementation(file => list(resolve(file)));
  const readSync = fs.readFileSync;
  const kernelSpy = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) =>
    file === "/proc/stat" ? kernelStat : Reflect.apply(readSync, fs, [file, ...args])) as typeof fs.readFileSync);
  restore = () => { kernelSpy.mockRestore(); readSpy.mockRestore(); statSpy.mockRestore(); listSpy.mockRestore(); };
});

afterEach(() => {
  restore();
  registry.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function begin() {
  const { receipt: { launchId, admissionOwner } } = beginLegacySpawnFixture(registry, {
    engine: "antigravity", cwd: directory, transport: "structured",
  });
  if (!admissionOwner) throw new Error("missing fixture admission");
  const marker = registry.rotateSpawnCapabilityForReceipt(launchId);
  registry.beginStructuredHostSetup(launchId, admissionOwner, at);
  registry.recordStructuredHostSetupWaiter(launchId, admissionOwner, waiter);
  registry.recordStructuredHostSetup(launchId, admissionOwner);
  return { launchId, admissionOwner, marker };
}

function failedSetup(scoped = true) {
  const launch = begin();
  const { launchId, admissionOwner } = launch;
  const stat = fs.statSync(directory + manager, { bigint: true });
  const scope: SetupScope = { waiter, native, unit, uid, work: true, manager: `${stat.dev}:${stat.ino}` };
  registry.recordStructuredHostSetup(launchId, admissionOwner, native);
  expect(registry.confirmStructuredHostSetupCleanup(launchId, admissionOwner, scoped ? { cleanupScope: scope } : {})).toBeFalse();
  registry.failStructuredSpawn(launchId, "setup failed", { announce: false });
  expect(registry.spawnReceipt(launchId)?.hostSetup?.cleanupTreeUnverified).toBeTrue();
  return launch;
}

async function repair(apply: boolean) {
  const results: { launchId: string; verdict: string; proof?: string }[] = [];
  await registry.repairUnverifiedLaunchSetups(apply, result => results.push(result));
  return results;
}

async function expectFenced(launchId: string) {
  const before = registry.spawnReceipt(launchId);
  await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
  for (const apply of [false, true]) expect(await repair(apply)).toMatchObject([{ launchId, verdict: "leave-alone" }]);
  expect(registry.spawnReceipt(launchId)).toEqual(before);
  expect(registry.launchSetupBlocker()).toBe(launchId);
}

function script(args: string[] = []) {
  const preload = path.join(directory, "fixture.ts");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const readSync = fs.readFileSync;
    fs.readFileSync = (file, ...args) => file === "/proc/stat" ? ${JSON.stringify(kernelStat)} : readSync(file, ...args);
    for (const method of ["readFile", "stat", "readdir"]) {
      const original = fs.promises[method].bind(fs.promises);
      fs.promises[method] = (file, ...args) => original(
        typeof file === "string" ? file.replace(/^\\/sys\\/fs\\/cgroup\\//, process.env.LLV_STATE_DIR + "/") : file, ...args);
    }
  `);
  const result = Bun.spawnSync([process.execPath, "--preload", preload, "scripts/reconcile-launch-setup.ts", ...args], {
    env: { ...process.env, LLV_STATE_DIR: directory, LLV_AGENT_REGISTRY_SQLITE: "sqlite" },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

linux("an observed scope survives deferred failure replay and collection releases deploy across reopen", async () => {
  const { launchId, admissionOwner } = begin();
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  try {
    const engine = captureProcessIdentity(child.pid);
    expect(await captureSetupScope(waiter, engine, unit.replace("123456", "987654"))).toBeUndefined();
    const scope = await captureSetupScope(waiter, engine, unit);
    expect(scope).toMatchObject({ unit, work: true, native: engine, waiter, uid });
    child.kill();
    await child.exited;
    expect(await captureSetupScope(waiter, engine, unit)).toBeUndefined();
    await registry.retainDeferredSetupFailure(registry.spawnReceipt(launchId)!, admissionOwner, "setup refused", {
      refused: [{ identity: engine, engine: true }], cleanupScope: scope, cleanupTreeUnverified: true,
    });
    registry.close();
    registry = open();
    expect((await registry.reconcileDeferredSetupFailures(1, () => {})).terminalized).toEqual([launchId]);
    expect(registry.spawnReceipt(launchId)?.hostSetup?.cleanupScope).toEqual(scope);
    expect(registry.launchSetupBlocker()).toBe(launchId);
    fs.rmSync(path.dirname(events), { recursive: true });
    expect(await repair(false)).toMatchObject([{ launchId, verdict: "would-confirm", proof: "collected scope" }]);
    await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    registry.close();
    registry = open();
    const saved = registry.spawnReceipt(launchId)!;
    expect(saved).toMatchObject({ state: "failed", admissionOwner: null,
      hostSetup: { cleanupConfirmed: true, cleanupCovered: [waiter, engine], cleanupUnresolvedPids: [] } });
    expect(saved.hostSetup?.cleanupTreeUnverified).toBeUndefined();
    expect(failedUnstagedLaunchSetup(saved)).toBeTrue();
    expect(registry.launchSetupBlocker()).toBeNull();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
  }
});

linux("an unmarked Antigravity descendant blocks deploy and the seat script until verified exit", async () => {
  const { launchId, marker } = failedSetup();
  const env = antigravityChildEnv({ ...process.env, LLV_SPAWN_CAPABILITY: marker }, directory);
  expect(env.LLV_SPAWN_CAPABILITY).toBeUndefined();
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { detached: true, env });
  const before = registry.spawnReceipt(launchId);
  try {
    fs.writeFileSync(events, "populated 1\n");
    await expectFenced(launchId);
    expect(JSON.parse(script(["--apply"]))).toMatchObject({ launchId, verdict: "leave-alone" });
    expect(child.exitCode).toBeNull();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
  }
  fs.writeFileSync(events, "populated 0\n");
  const proof = { launchId, proof: "empty scope", roots: [waiter, native].map(root => ({ pid: root.pid, status: "dead" })) };
  expect(JSON.parse(script())).toEqual({ ...proof, verdict: "would-confirm" });
  expect(registry.spawnReceipt(launchId)).toEqual(before);
  expect(registry.launchSetupBlocker()).toBe(launchId);
  expect(JSON.parse(script(["--apply"]))).toEqual({ ...proof, verdict: "confirmed" });
  expect(registry.launchSetupBlocker()).toBeNull();
  expect(script(["--apply"])).toBe("");
});

for (const mode of ["deploy", "apply"]) {
  linux(`a marked parent forks and exits during ${mode} inspection`, async () => {
    const { launchId, marker } = failedSetup();
    const members = new Map([["parent", marker]]);
    onRead = () => {
      members.set("child", members.get("parent")!);
      members.delete("parent");
      fs.writeFileSync(events, `populated ${Number(members.size > 0)}\n`);
      onRead = undefined;
    };
    if (mode === "deploy") await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    else expect(await repair(true)).toMatchObject([{ launchId, verdict: "leave-alone" }]);
    expect([...members]).toEqual([["child", marker]]);
    expect(registry.launchSetupBlocker()).toBe(launchId);
    members.clear();
    fs.writeFileSync(events, "populated 0\n");
    if (mode === "deploy") await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    else expect(await repair(true)).toMatchObject([{ launchId, verdict: "confirmed" }]);
    expect(registry.launchSetupBlocker()).toBeNull();
  });
}

linux("a different caller with registry access cannot preview or confirm a marked launch", async () => {
  const { launchId, marker } = failedSetup();
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    env: { ...process.env, LLV_SPAWN_CAPABILITY: marker },
  });
  const caller = spyOn(process, "getuid").mockReturnValue(uid === 0 ? 1 : 0);
  try {
    // Even an empty view of another manager must not count.
    await expectFenced(launchId);
    expect(child.exitCode).toBeNull();
  } finally {
    caller.mockRestore();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
  }
  expect(await repair(true)).toMatchObject([{ launchId, verdict: "confirmed" }]);
});

for (const kind of ["EACCES", "EIO", "missing events", "malformed", "conflict", "missing manager",
  "replaced manager", "unbound root", "extra root", "live survivor", "unresolved pid"] as const) {
  linux(`unverified cleanup stays fenced with ${kind} evidence`, async () => {
    const { launchId } = failedSetup();
    if (kind === "EACCES" || kind === "EIO") onRead = () => { throw Object.assign(new Error(kind), { code: kind }); };
    if (kind === "missing events") fs.unlinkSync(events);
    if (kind === "malformed") fs.writeFileSync(events, "frozen 0\n");
    if (kind === "conflict") fs.writeFileSync(events, "populated 0\npopulated 1\n");
    if (kind === "missing manager") fs.rmSync(directory + manager, { recursive: true });
    if (kind === "replaced manager") onRead = () => {
      fs.renameSync(directory + manager, directory + "/prior");
      fs.mkdirSync(path.dirname(events), { recursive: true });
      fs.writeFileSync(events, "populated 0\n");
      onRead = undefined;
    };
    registry.agentStateWrite(file => {
      const setup = file.receipts[launchId]!.hostSetup!;
      if (kind === "unbound root") setup.cleanupScope!.native.startIdentity = "5000002:3";
      if (kind === "extra root") setup.processes.push(captureProcessIdentity(5_000_003, undefined, "5000003:3"));
      if (kind === "live survivor") setup.cleanupSurvivors = [captureProcessIdentity(process.pid)];
      if (kind === "unresolved pid") setup.cleanupUnresolvedPids = [process.pid];
    });
    await expectFenced(launchId);
  });
}

for (const kind of ["scope", "marker", "process"] as const) {
  linux(`the writer rejects a change of ${kind} during inspection`, async () => {
    const { launchId } = failedSetup();
    onRead = () => {
      onRead = undefined;
      if (kind === "marker") registry.rotateSpawnCapabilityForReceipt(launchId);
      else registry.agentStateWrite(file => {
        const setup = file.receipts[launchId]!.hostSetup!;
        if (kind === "scope") setup.cleanupScope!.unit = unit.replace("123456", "987654");
        else setup.processes.push(captureProcessIdentity(process.pid));
      });
    };
    expect(await repair(true)).toMatchObject([{ launchId, verdict: "leave-alone", reason: "custody changed or proof expired" }]);
    expect(registry.launchSetupBlocker()).toBe(launchId);
  });
}

linux("legacy receipts require a verified kernel reboot, including through the seat script", async () => {
  const { launchId } = failedSetup(false);
  await expectFenced(launchId);
  expect(JSON.parse(script(["--apply"]))).toMatchObject({ launchId, verdict: "leave-alone" });
  const prior = ["aaaaaaaa", "bbbb", "cccc", "dddd", "eeeeeeeeeeee"].join("-");
  for (const epoch of [null, "unknown", native.bootEpoch!.replace(/pid:\[\d+\]/, "pid:[1]"),
    native.bootEpoch!.replace(/^linux:[^:]+:/, `linux:${prior}:`)]) {
    registry.agentStateWrite(file => {
      for (const root of file.receipts[launchId]!.hostSetup!.processes) root.bootEpoch = epoch;
    });
    if (!epoch?.includes(prior)) await expectFenced(launchId);
  }
  expect(JSON.parse(script())).toMatchObject({ launchId, verdict: "would-confirm", proof: "previous boot" });
  expect(registry.launchSetupBlocker()).toBe(launchId);
  expect(JSON.parse(script(["--apply"]))).toMatchObject({ launchId, verdict: "confirmed", proof: "previous boot" });
  expect(registry.launchSetupBlocker()).toBeNull();
});

linux("the seat script leaves unrelated setups and staged launches untouched", () => {
  const ordinary = failedSetup();
  const staged = failedSetup();
  registry.agentStateWrite(file => {
    const setup = file.receipts[ordinary.launchId]!.hostSetup!;
    setup.cleanupCovered = [waiter, native];
    delete setup.cleanupTreeUnverified;
    const receipt = file.receipts[staged.launchId]!;
    receipt.state = "completed";
    receipt.key = { engine: "antigravity", sessionId: "completed-setup" };
  });
  const snapshots = () => [registry.spawnReceipt(ordinary.launchId), registry.spawnReceipt(staged.launchId)];
  const before = snapshots();
  expect(script(["--apply"])).toBe("");
  expect(snapshots()).toEqual(before);
});

const deadOwner = captureProcessIdentity(5_000_009, undefined, "5000009:9");

/** The production record: a resume successor left "starting" after both setup
    roots exited. Its artifact path is the transcript it resumes, and the
    setup never staged. By default its admitting Viewer is this live process. */
function stuckResume(owner: "dead" | "live" = "live") {
  const { launchId, admissionOwner } = begin();
  const stat = fs.statSync(directory + manager, { bigint: true });
  const scope: SetupScope = { waiter, native, unit, uid, work: true, manager: `${stat.dev}:${stat.ino}` };
  registry.recordStructuredHostSetup(launchId, admissionOwner, native);
  expect(registry.confirmStructuredHostSetupCleanup(launchId, admissionOwner, { cleanupScope: scope })).toBeFalse();
  const transcript = path.join(directory, "resumed.jsonl");
  registry.agentStateWrite(file => {
    const receipt = file.receipts[launchId]!;
    receipt.purpose = "resume-successor";
    receipt.resumeSourcePath = transcript;
    receipt.artifactPath = transcript;
    receipt.artifactLifecycle = "materialized";
    receipt.hostSetup!.cleanupIncomplete = true;
    if (owner === "dead") receipt.admissionOwner = deadOwner;
  });
  expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "starting", key: null, verifiedHost: null,
    admissionOwner: owner === "live" ? admissionOwner : deadOwner,
    hostSetup: { phase: "executing", execPermitGranted: true, execProcessRecorded: true,
      cleanupIncomplete: true, cleanupTreeUnverified: true, cleanupUnresolvedPids: [waiter.pid, native.pid] } });
  expect(registry.launchSetupBlocker()).toBe(launchId);
  return launchId;
}

async function expectUntouched(launchId: string) {
  const before = registry.spawnReceipt(launchId);
  await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
  for (const apply of [false, true]) {
    for (const result of await repair(apply)) expect(result).toMatchObject({ launchId, verdict: "leave-alone" });
  }
  expect(registry.spawnReceipt(launchId)).toEqual(before);
  expect(registry.launchSetupBlocker()).toBe(launchId);
}

for (const owner of ["live", "dead"] as const) {
  for (const mode of ["deploy", "apply", "script"] as const) {
    linux(`a starting resume setup with gone roots and a ${owner} owner is failed and confirmed by ${mode}`, async () => {
      const launchId = stuckResume(owner);
      const before = registry.spawnReceipt(launchId);
      expect(await repair(false)).toMatchObject([{ launchId, verdict: "would-confirm", proof: "empty scope" }]);
      expect(registry.spawnReceipt(launchId)).toEqual(before);
      if (mode === "deploy") await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
      else if (mode === "apply") expect(await repair(true)).toMatchObject([{ launchId, verdict: "confirmed" }]);
      else expect(JSON.parse(script(["--apply"]))).toMatchObject({ launchId, verdict: "confirmed", proof: "empty scope" });
      registry.close();
      registry = open();
      const saved = registry.spawnReceipt(launchId)!;
      expect(saved).toMatchObject({ state: "failed", hostSetup: { cleanupConfirmed: true, cleanupUnresolvedPids: [] } });
      expect(saved.error).toContain("died unadopted");
      expect(saved.hostSetup?.cleanupTreeUnverified).toBeUndefined();
      expect(saved.hostSetup?.cleanupIncomplete).toBeUndefined();
      expect(registry.launchSetupBlocker()).toBeNull();
    });
  }
}

for (const kind of ["live root", "live descendant", "unreadable scope", "live survivor", "adopted"] as const) {
  linux(`a starting setup with ${kind} is left untouched and still blocks`, async () => {
    const launchId = stuckResume();
    if (kind === "live descendant") fs.writeFileSync(events, "populated 1\n");
    if (kind === "unreadable scope") onRead = () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
    registry.agentStateWrite(file => {
      const setup = file.receipts[launchId]!.hostSetup!;
      if (kind === "live root") setup.processes.push(captureProcessIdentity(process.pid));
      if (kind === "live survivor") setup.cleanupSurvivors = [captureProcessIdentity(process.pid)];
      if (kind === "adopted") setup.adoptionClaimEpoch = 1;
    });
    await expectUntouched(launchId);
    if (kind === "live descendant") {
      fs.writeFileSync(events, "populated 0\n");
      await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
      expect(registry.spawnReceipt(launchId)).toMatchObject({ state: "failed", hostSetup: { cleanupConfirmed: true } });
      expect(registry.launchSetupBlocker()).toBeNull();
    }
  });
}

const priorBoot = native.bootEpoch?.replace(/^linux:[^:]+:/, `linux:${["aaaaaaaa", "bbbb", "cccc", "dddd", "eeeeeeeeeeee"].join("-")}:`);

/** A host shutdown refused the engine's scope after the exec permit: the
    launch owner recorded the waiter alone and could not verify its tree. */
function cutByShutdown(bootEpoch: string | null | undefined) {
  const launch = begin();
  const { launchId, admissionOwner } = launch;
  registry.failStructuredSpawn(launchId, "setup failed", {
    announce: false, releaseSetupOwner: admissionOwner, setupCleanupEvidence: { cleanupIncomplete: true },
  });
  registry.agentStateWrite(file => { file.receipts[launchId]!.hostSetup!.processes[0]!.bootEpoch = bootEpoch; });
  const setup = registry.spawnReceipt(launchId)!.hostSetup!;
  expect(setup).toMatchObject({ phase: "executing", execPermitGranted: true, cleanupTreeUnverified: true,
    cleanupUnresolvedPids: [waiter.pid] });
  expect(setup.processes).toHaveLength(1);
  expect(setup.execProcessRecorded).toBeUndefined();
  expect(setup.cleanupScope).toBeUndefined();
  expect(registry.launchSetupBlocker()).toBe(launchId);
  return launch;
}

for (const mode of ["deploy", "script"] as const) {
  linux(`a waiter-only setup of an earlier boot is confirmed by ${mode}`, async () => {
    const { launchId } = cutByShutdown(priorBoot);
    const before = registry.spawnReceipt(launchId);
    const proof = { launchId, proof: "previous boot", roots: [{ pid: waiter.pid, status: "dead" }] };
    expect(JSON.parse(script(["--dry-run"]))).toEqual({ ...proof, verdict: "would-confirm" });
    expect(registry.spawnReceipt(launchId)).toEqual(before);
    expect(registry.launchSetupBlocker()).toBe(launchId);
    if (mode === "deploy") await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    else expect(JSON.parse(script(["--apply"]))).toEqual({ ...proof, verdict: "confirmed" });
    registry.close();
    registry = open();
    const saved = registry.spawnReceipt(launchId)!;
    expect(saved).toMatchObject({ state: "failed", admissionOwner: null, hostSetup: { cleanupConfirmed: true } });
    expect(failedUnstagedLaunchSetup(saved)).toBeTrue();
    expect(registry.launchSetupBlocker()).toBeNull();
    expect(script(["--apply"])).toBe("");
  });
}

for (const kind of ["current boot", "no process", "null boot identity", "absent boot identity", "unreadable boot identity",
  "mixed boots", "adopted", "live survivor", "a masked boot ID on the same kernel", "an unreadable kernel boot time",
  "no setup start time"] as const) {
  linux(`a waiter-only setup with ${kind} keeps holding deploy`, async () => {
    const { launchId } = cutByShutdown(kind === "current boot" ? waiter.bootEpoch : kind === "null boot identity" ? null
      : kind === "absent boot identity" ? undefined : kind === "unreadable boot identity" ? "unknown" : priorBoot);
    registry.agentStateWrite(file => {
      const setup = file.receipts[launchId]!.hostSetup!;
      if (kind === "no process") setup.processes = [];
      // The same waiter seen again on this boot is still one process record.
      if (kind === "mixed boots") setup.processes.push(waiter);
      if (kind === "adopted") setup.adoptionClaimEpoch = 1;
      if (kind === "live survivor") setup.cleanupSurvivors = [captureProcessIdentity(process.pid)];
      if (kind === "no setup start time") delete file.receipts[launchId]!.hostSetupStartedAt;
    });
    // The container shows another boot ID; its kernel was already running.
    if (kind === "a masked boot ID on the same kernel") kernelStat = `btime ${at / 1000 - 60}\n`;
    if (kind === "an unreadable kernel boot time") kernelStat = "";
    await expectFenced(launchId);
    if (kind === "a masked boot ID on the same kernel") {
      expect(JSON.parse(script(["--apply"]))).toMatchObject({ launchId, verdict: "leave-alone", reason: "missing process evidence" });
      expect(registry.launchSetupBlocker()).toBe(launchId);
    }
  });
}

linux("a waiter PID reused on this boot does not hold an earlier boot's setup", async () => {
  const { launchId } = cutByShutdown(priorBoot);
  registry.agentStateWrite(file => {
    const setup = file.receipts[launchId]!.hostSetup!;
    setup.processes[0]!.pid = process.pid;
    setup.cleanupUnresolvedPids = [process.pid];
  });
  kernelStat = `btime ${at / 1000 - 60}\n`;
  await expectFenced(launchId);
  kernelStat = `btime ${at / 1000 + 60}\n`;
  expect(await repair(true)).toMatchObject([{ launchId, verdict: "confirmed", proof: "previous boot" }]);
  expect(registry.spawnReceipt(launchId)?.admissionOwner).toBeNull();
  expect(registry.launchSetupBlocker()).toBeNull();
});

for (const holder of ["same", "successor"] as const) {
  linux(`a resume cut by an earlier boot releases only its own writer claim (${holder})`, async () => {
    const key = { engine: "claude" as const, sessionId: ["11111111", "1111", "4111", "8111", "111111111111"].join("-") };
    const transcript = path.join(directory, key.sessionId + ".jsonl");
    fs.writeFileSync(transcript, "");
    const owner = captureProcessIdentity(process.pid);
    const conversation = registry.ensureConversation("claude", transcript, "default");
    registry.upsert({ key, artifactPath: transcript, cwd: directory, accountId: "default", host: null,
      structuredHost: structuredHostFixture(null), launchProfile: emptyLaunchProfile({ cwd: directory, title: "Restore the seat" }),
      status: "dead", claimOwner: null, claimEpoch: 1, pendingAction: null });
    const begun = registry.beginSpawnRequest({ engine: "claude", cwd: directory, transport: "structured",
      purpose: "resume-successor", expectedArtifactPath: transcript, conversationId: conversation.id,
      accountId: "default", launchProfile: emptyLaunchProfile({ cwd: directory, title: "Restore the seat" }) });
    if (begun.kind !== "created") throw new Error("expected a resume");
    const { launchId } = begun.receipt;
    const claim = registry.claimStructuredHost(key, owner, { allowUnhosted: true })!;
    registry.beginStructuredHostSetup(launchId, owner, at);
    registry.recordStructuredHostSetupWaiter(launchId, owner, waiter);
    registry.recordStructuredHostSetup(launchId, owner);
    registry.failStructuredSpawn(launchId, "setup failed", { announce: false, releaseSetupOwner: owner,
      resumeClaimEpoch: claim.claimEpoch, setupCleanupEvidence: { cleanupIncomplete: true } });
    // On its own boot the resume keeps the claim, so nobody else can write.
    await expectFenced(launchId);
    expect(registry.hostEntry(key)?.claimOwner).toBe(claim.claimOwner);
    if (holder === "successor") {
      expect(registry.releaseStructuredHostClaim(key, claim.claimOwner!, claim.claimEpoch)).toBeTrue();
      expect(registry.claimStructuredHost(key, owner)?.claimEpoch).toBe(claim.claimEpoch + 1);
    }
    registry.agentStateWrite(file => { file.receipts[launchId]!.hostSetup!.processes[0]!.bootEpoch = priorBoot; });
    // A different boot ID on the same kernel releases neither fence.
    const held = registry.hostEntry(key)?.claimOwner;
    kernelStat = `btime ${at / 1000 - 60}\n`;
    await expectFenced(launchId);
    expect(registry.hostEntry(key)?.claimOwner).toBe(held);
    kernelStat = `btime ${at / 1000 + 60}\n`;
    expect(await repair(false)).toMatchObject([{ launchId, verdict: "would-confirm", proof: "previous boot" }]);
    expect(await repair(true)).toMatchObject([{ launchId, verdict: "confirmed", proof: "previous boot" }]);
    expect(registry.spawnReceipt(launchId)).toMatchObject({ admissionOwner: null, hostSetup: { cleanupConfirmed: true } });
    expect(registry.hostEntry(key)?.claimOwner).toBe(holder === "same" ? null : claim.claimOwner);
    expect(registry.launchSetupBlocker()).toBeNull();
  });
}
