import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { AgentRegistry, failedUnstagedLaunchSetup } from "./registry";
import { beginLegacySpawnFixture } from "./registryTestFixtures";

const linux = test.skipIf(process.platform !== "linux");
const at = Date.parse("2026-01-01T00:00:00Z");
let directory: string;
let registry: AgentRegistry;
let restore: () => void;
let pids: string[] | null;

function open() {
  return new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined,
    { sqliteMode: "sqlite", now: () => at });
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "setup-proof-"));
  registry = open();
  // Only test-owned processes participate. Read their real kernel environments.
  pids = [String(process.pid)];
  const reader: { readdir(dir: string): Promise<string[]> } = fs.promises;
  const read = reader.readdir.bind(reader);
  const spy = spyOn(reader, "readdir").mockImplementation(async dir => {
    if (dir !== "/proc") return read(dir);
    if (!pids) throw Object.assign(new Error("procfs missing"), { code: "ENOENT" });
    return pids;
  });
  restore = () => spy.mockRestore();
});

afterEach(() => {
  restore();
  registry.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function failedSetup() {
  const { receipt: { launchId, admissionOwner } } = beginLegacySpawnFixture(registry, {
    engine: "codex", cwd: directory, transport: "structured",
  });
  if (!admissionOwner) throw new Error("missing fixture admission");
  const marker = registry.rotateSpawnCapabilityForReceipt(launchId);
  registry.beginStructuredHostSetup(launchId, admissionOwner, at);
  // Above the Linux PID ceiling, in this boot and PID namespace.
  const root = captureProcessIdentity(5_000_001, undefined, "5000001:1");
  registry.recordStructuredHostSetup(launchId, admissionOwner, root);
  expect(registry.confirmStructuredHostSetupCleanup(launchId, admissionOwner, {})).toBeFalse();
  registry.failStructuredSpawn(launchId, "setup failed", { announce: false });
  expect(registry.spawnReceipt(launchId)?.hostSetup?.cleanupTreeUnverified).toBeTrue();
  return { launchId, marker, root };
}

linux("an absent marker covers dead roots and releases the deploy census across reopen", async () => {
  const { launchId, root } = failedSetup();
  expect(registry.launchSetupBlocker()).toBe(launchId);
  await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
  registry.close();
  registry = open();
  const saved = registry.spawnReceipt(launchId);
  if (!saved) throw new Error("missing persisted receipt");
  expect(saved).toMatchObject({ state: "failed", admissionOwner: null,
    hostSetup: { cleanupConfirmed: true, cleanupCovered: [root], cleanupUnresolvedPids: [] } });
  expect(saved.hostSetup?.cleanupTreeUnverified).toBeUndefined();
  expect(failedUnstagedLaunchSetup(saved)).toBeTrue();
  expect(registry.launchSetupBlocker()).toBeNull();
});

linux("a detached descendant retaining the launch marker blocks only its own receipt", async () => {
  const live = failedSetup();
  const gone = failedSetup();
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    env: { ...process.env, LLV_SPAWN_CAPABILITY: live.marker }, detached: true,
  });
  try {
    pids = [String(process.pid), String(child.pid)];
    await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    expect(registry.launchSetupBlocker()).toBe(live.launchId);
    expect(registry.spawnReceipt(live.launchId)?.hostSetup?.cleanupConfirmed).toBeUndefined();
    expect(registry.spawnReceipt(gone.launchId)?.hostSetup?.cleanupConfirmed).toBeTrue();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
  }
});

const files: { readFile(file: string, encoding: "utf8"): Promise<string> } = fs.promises;

for (const source of ["stat", "status", "environ"]) for (const code of ["ENOENT", "ESRCH", "EIO"]) {
  linux(`a process returning ${code} while reading ${source} is ${code === "EIO" ? "unverified" : "gone"}`, async () => {
    const { launchId } = failedSetup();
    const read = files.readFile.bind(files);
    const spy = spyOn(files, "readFile").mockImplementation(async (file, encoding) => {
      if (file === `/proc/${process.pid}/${source}`) throw Object.assign(new Error("process read failed"), { code });
      return read(file, encoding);
    });
    try { await registry.reconcileFailedLaunchSetup(Date.now() + 5_000); }
    finally { spy.mockRestore(); }
    expect(registry.launchSetupBlocker()).toBe(code === "EIO" ? launchId : null);
    expect(registry.spawnReceipt(launchId)?.hostSetup?.cleanupConfirmed).toBe(code === "EIO" ? undefined : true);
  });
}

for (const [kind, complete] of [
  ["sshd", true], ["sshd-session", true], ["32 hops", true], ["33 hops", false],
  ["other root before sshd", false], ["missing ancestor", false], ["parent is init", false],
  ["unreadable cgroup", false], ["agent scope", false], ["nested scope", false], ["different user", false],
] as const) {
  linux(`an inaccessible environment requires both a login scope and SSH ancestry (${kind})`, async () => {
    const { launchId } = failedSetup();
    const read = files.readFile.bind(files);
    const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
    const uid = process.getuid!();
    const status = (name: string, owner: number, parent: number) => `Name:\t${name}\nUid:\t${owner}\nPPid:\t${parent}\n`;
    const spy = spyOn(files, "readFile").mockImplementation(async (file, encoding) => {
      if (file === `/proc/${process.pid}/status`) return status("login", uid, kind === "parent is init" ? 1 : 5_000_001);
      if (file === `/proc/${process.pid}/environ`) throw denied;
      if (file === `/proc/${process.pid}/cgroup`) {
        if (kind === "unreadable cgroup") throw denied;
        const scope = kind === "agent scope" ? "delegatus-agent-work.scope"
          : kind === "nested scope" ? "session-42.scope/child" : "session-42.scope";
        return `0::/user.slice/user-${kind === "different user" ? uid + 1 : uid}.slice/${scope}\n`;
      }
      const parent = /^\/proc\/(50000\d\d)\/status$/.exec(file);
      if (parent) {
        if (kind === "missing ancestor") throw Object.assign(new Error("parent exited"), { code: "ENOENT" });
        const pid = Number(parent[1]);
        const hop = pid - 5_000_000;
        if (kind === "other root before sshd" && hop === 1) return status("shell", 0, pid + 1);
        if (hop < (kind === "32 hops" ? 32 : kind === "33 hops" ? 33 : 2)) return status("shell", 100, pid + 1);
        return status(kind === "sshd-session" ? kind : "sshd", 0, 1);
      }
      return read(file, encoding);
    });
    try { await registry.reconcileFailedLaunchSetup(Date.now() + 5_000); }
    finally { spy.mockRestore(); }
    expect(registry.launchSetupBlocker()).toBe(complete ? null : launchId);
    expect(registry.spawnReceipt(launchId)?.hostSetup?.cleanupConfirmed).toBe(complete ? true : undefined);
  });
}

for (const kind of ["empty", "unreadable", "missing marker", "marker changed", "late process", "live survivor", "unresolved pid"] as const) {
  linux(`unverified cleanup stays fenced with ${kind} evidence`, async () => {
    const { launchId } = failedSetup();
    if (kind === "empty") pids = [];
    if (kind === "unreadable") pids = null;
    registry.agentStateWrite(file => {
      const receipt = file.receipts[launchId]!;
      if (kind === "missing marker") receipt.spawnCapabilityDigest = null;
      if (kind === "live survivor") receipt.hostSetup!.cleanupSurvivors = [captureProcessIdentity(process.pid)];
      if (kind === "unresolved pid") receipt.hostSetup!.cleanupUnresolvedPids = [process.pid];
    });
    const pending = registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    if (kind === "marker changed") registry.rotateSpawnCapabilityForReceipt(launchId);
    if (kind === "late process") registry.agentStateWrite(file => {
      file.receipts[launchId]!.hostSetup!.processes.push(captureProcessIdentity(process.pid));
    });
    await pending;
    expect(registry.launchSetupBlocker()).toBe(launchId);
    expect(registry.spawnReceipt(launchId)?.hostSetup?.cleanupConfirmed).toBeUndefined();
  });
}

linux("the seat script previews without writing, applies once and skips unrelated receipts", () => {
  const { launchId, marker } = failedSetup();
  const other = failedSetup();
  const completed = failedSetup();
  registry.agentStateWrite(file => {
    const staged = file.receipts[completed.launchId]!;
    staged.state = "completed";
    staged.key = { engine: "codex", sessionId: "completed-setup" };
    const setup = file.receipts[other.launchId]!.hostSetup!;
    setup.cleanupCovered = [other.root];
    delete setup.cleanupTreeUnverified;
  });
  const unrelated = registry.spawnReceipt(other.launchId);
  const before = registry.spawnReceipt(launchId);
  const preload = path.join(directory, "fixture.ts");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const read = fs.promises.readdir.bind(fs.promises);
    fs.promises.readdir = (dir, ...args) => dir === "/proc"
      ? Promise.resolve(process.env.FIXTURE_UNREADABLE ? [] : [String(process.pid)]) : read(dir, ...args);
  `);
  const run = (args: string[] = [], env: Record<string, string> = {}) => {
    const result = Bun.spawnSync([process.execPath, "--preload", preload, "scripts/reconcile-launch-setup.ts", ...args], {
      env: { ...process.env, LLV_STATE_DIR: directory, LLV_AGENT_REGISTRY_SQLITE: "sqlite", ...env },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const proof = { launchId, roots: [{ pid: 5_000_001, status: "dead" }], markerFound: false, censusComplete: true };
  expect(JSON.parse(run())).toEqual({ ...proof, verdict: "would-confirm" });
  expect(JSON.parse(run(["--apply"], { LLV_SPAWN_CAPABILITY: marker }))).toEqual({
    ...proof, markerFound: true, verdict: "leave-alone", reason: "live launch marker",
  });
  expect(JSON.parse(run(["--apply"], { FIXTURE_UNREADABLE: "1" }))).toEqual({
    ...proof, markerFound: null, censusComplete: false, verdict: "leave-alone", reason: "incomplete process census",
  });
  expect(registry.spawnReceipt(launchId)).toEqual(before);
  expect(registry.launchSetupBlocker()).toBe(launchId);
  expect(JSON.parse(run(["--apply"]))).toEqual({ ...proof, verdict: "confirmed" });
  expect(registry.launchSetupBlocker()).toBeNull();
  expect(registry.spawnReceipt(other.launchId)).toEqual(unrelated);
  expect(run(["--apply"])).toBe("");
});
