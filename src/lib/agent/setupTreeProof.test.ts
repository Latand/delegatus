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
let pids: string[];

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
  const spy = spyOn(reader, "readdir").mockImplementation(dir => dir === "/proc" ? Promise.resolve(pids) : read(dir));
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
    pids.push(String(child.pid));
    await registry.reconcileFailedLaunchSetup(Date.now() + 5_000);
    expect(registry.launchSetupBlocker()).toBe(live.launchId);
    expect(registry.spawnReceipt(live.launchId)?.hostSetup?.cleanupConfirmed).toBeUndefined();
    expect(registry.spawnReceipt(gone.launchId)?.hostSetup?.cleanupConfirmed).toBeTrue();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
  }
});

for (const kind of ["empty", "unreadable", "missing marker", "marker changed", "late process", "live survivor", "unresolved pid"] as const) {
  linux(`unverified cleanup stays fenced with ${kind} evidence`, async () => {
    const { launchId } = failedSetup();
    if (kind === "empty") pids = [];
    if (kind === "unreadable") pids.push("5000002");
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
  const { launchId } = failedSetup();
  const other = failedSetup();
  registry.agentStateWrite(file => {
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
    fs.promises.readdir = (dir, ...args) => dir === "/proc" ? Promise.resolve([String(process.pid)]) : read(dir, ...args);
  `);
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, "--preload", preload, "scripts/reconcile-launch-setup.ts", ...args], {
      env: { ...process.env, LLV_STATE_DIR: directory, LLV_AGENT_REGISTRY_SQLITE: "sqlite" },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const proof = { launchId, roots: [{ pid: 5_000_001, status: "dead" }], markerFound: false, censusComplete: true };
  expect(JSON.parse(run())).toEqual({ ...proof, verdict: "would-confirm" });
  expect(registry.spawnReceipt(launchId)).toEqual(before);
  expect(registry.launchSetupBlocker()).toBe(launchId);
  expect(JSON.parse(run("--apply"))).toEqual({ ...proof, verdict: "confirmed" });
  expect(registry.launchSetupBlocker()).toBeNull();
  expect(registry.spawnReceipt(other.launchId)).toEqual(unrelated);
  expect(run("--apply")).toBe("");
});
