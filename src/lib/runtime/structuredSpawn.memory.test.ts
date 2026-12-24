import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, spyOn, test } from "bun:test";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { agentRegistry, AgentRegistry, failedUnstagedLaunchSetup, setAgentRegistryForTests } from "@/lib/agent/registry";
import { spawnResponseForReceipt } from "@/lib/agent/spawnResponse";
import { procBackend } from "@/lib/proc";
import type { RuntimeHostClient } from "./client";
import { defaultStartHost, spawnStructuredConversation } from "./structuredSpawn";

const GIB = 1024 ** 3;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-spawn-memory-"));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function fixture(engine: "claude" | "codex" | "copilot" = "codex") {
  const cwd = fs.mkdtempSync(path.join(sandbox, "launch-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const launchProfile = emptyLaunchProfile({ cwd, title: "Check launch memory admission" });
  const begun = registry.beginSpawnRequest({ engine, cwd, transport: "structured", launchProfile });
  if (begun.kind !== "created") throw new Error("fixture receipt missing");
  let admissions = 0;
  const client = {
    command: async () => { admissions++; throw new Error("runtime admission reached"); },
    transitionOperation: async () => {},
  } as unknown as RuntimeHostClient;
  return {
    registry, receipt: begun.receipt, admissions: () => admissions,
    input: {
      engine, registry, receipt: begun.receipt,
      spec: { command: engine, engine, cwd, windowName: "memory", launchProfile },
      account: { engine, accountId: "account-a", kind: "managed" as const, home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" as const } },
      "prompt": "Check memory admission", client,
    },
  };
}

test.each(["claude", "codex", "copilot"] as const)("a memory-starved %s launch fails before runtime admission and persists its measured reason", async (engine) => {
  const memory = spyOn(procBackend, "systemMemory").mockReturnValue({
    ramTotal: 31 * GIB, ramAvailable: GIB, swapTotal: 24 * GIB, swapUsed: 19.5 * GIB,
  });
  const launch = fixture(engine);
  try {
    await expect(spawnStructuredConversation(launch.input)).rejects.toThrow(
      "Agent launch refused: 1024 MiB RAM available; at least 2048 MiB required. Retry after memory is freed.",
    );
    expect(launch.admissions()).toBe(0);
    const reopened = new AgentRegistry(launch.registry.filename, undefined, undefined, { sqliteMode: "off" });
    const receipt = reopened.readOnlySnapshot().receipts[launch.receipt.launchId]!;
    expect(receipt).toMatchObject({ state: "failed", admissionOwner: null, artifactPath: null });
    expect(spawnResponseForReceipt(receipt)).toMatchObject({
      state: "failed", launched: false, initialMessage: "failed", path: null,
      error: expect.stringContaining("1024 MiB RAM available; at least 2048 MiB required"),
    });
    expect(Object.keys(reopened.readOnlySnapshot().entries)).toHaveLength(0);
  } finally { memory.mockRestore(); }
});

test.each([2 * GIB, 117 * GIB, null])("structured admission proceeds at healthy or unavailable RAM (%s)", async (available) => {
  const memory = spyOn(procBackend, "systemMemory").mockReturnValue(available === null
    ? null : { ramTotal: 135 * GIB, ramAvailable: available, swapTotal: 24 * GIB, swapUsed: 24 * GIB });
  const launch = fixture();
  try {
    await expect(spawnStructuredConversation(launch.input)).rejects.toThrow("runtime admission reached");
    expect(launch.admissions()).toBe(1);
  } finally { memory.mockRestore(); }
});

test.each(["codex", "claude"] as const)("%s refuses native exec when RAM drops during final authorization", async engine => {
  const launch = fixture(engine);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let available = 4 * GIB;
  const sample = () => ({ ramTotal: 31 * GIB, ramAvailable: available, swapTotal: 0, swapUsed: 0 });
  const memory = spyOn(procBackend, "systemMemory").mockImplementation(sample);
  const portable = procBackend.name === "portable" && procBackend.resourceSystemMemory
    ? spyOn(procBackend, "resourceSystemMemory").mockImplementation(async () => sample()) : null;
  const cpu = process.env.DELEGATUS_AGENT_CPU;
  process.env.DELEGATUS_AGENT_CPU = "off";
  const restoreFeatures = setCodexFeatureReaderForTest(() => []);
  const runtime = {
    command: async () => ({ operationId: launch.receipt.launchId, replayed: false, receipt: {
      operationId: launch.receipt.launchId, idempotencyKey: launch.receipt.launchId, conversationId: launch.receipt.conversationId,
      kind: "spawn", status: "queued", reason: null, at: launch.receipt.createdAt, revision: 1,
    } }),
    transitionOperation: async () => {},
  } as unknown as RuntimeHostClient;
  let nativeStarts = 0;
  const spawnProcess = () => { nativeStarts++; throw new Error("fixture reached native spawn"); };
  const starting = spawnStructuredConversation({ ...launch.input, client: runtime }, {
    startHost: (input, capability) => defaultStartHost({ ...input, authorize: async () => {
      await input.authorize?.();
      entered.resolve();
      await release.promise;
    } }, capability, {
      codex: { spawnProcess, readProtocolVersion: () => "0.172.0" },
      claude: { spawnProcess, readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }) },
    }),
  });
  try {
    await Promise.race([entered.promise, starting.then(() => { throw new Error("host escaped authorization"); })]);
    expect(launch.registry.spawnReceipt(launch.receipt.launchId)?.hostSetup?.phase).toBe("preparing");
    available = 1536 * 1024 ** 2;
    release.resolve();
    const reason = "Agent launch refused: 1536 MiB RAM available; at least 2048 MiB required. Retry after memory is freed.";
    await expect(starting).rejects.toThrow(reason);
    expect(nativeStarts).toBe(0);
    const reopened = new AgentRegistry(launch.registry.filename, undefined, undefined, { sqliteMode: "off" });
    const previous = agentRegistry();
    try {
      const receipt = reopened.spawnReceipt(launch.receipt.launchId)!;
      expect(receipt).toMatchObject({ state: "failed", admissionOwner: null, key: null, artifactPath: null, error: reason,
        membershipAdmitted: true, hostSetup: { memoryExecWithheld: true, cleanupConfirmed: true } });
      expect(failedUnstagedLaunchSetup(receipt)).toBe(true);
      setAgentRegistryForTests(reopened);
      const { defaultPipelinePorts } = await import("@/lib/pipelines/engine");
      expect(defaultPipelinePorts().spawnReceipt(receipt.launchId)).toMatchObject({ state: "failed", neverBegan: true, error: reason });
    } finally {
      setAgentRegistryForTests(previous);
      reopened.close();
    }
  } finally {
    release.resolve();
    await starting.catch(() => {});
    launch.registry.close();
    restoreFeatures();
    memory.mockRestore();
    portable?.mockRestore();
    if (cpu === undefined) delete process.env.DELEGATUS_AGENT_CPU;
    else process.env.DELEGATUS_AGENT_CPU = cpu;
  }
}, 15_000);
