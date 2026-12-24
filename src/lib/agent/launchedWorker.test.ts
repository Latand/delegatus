import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { RegisteredSuccessorProvider } from "@/lib/accounts/migration/provider";
import type { ProviderReceipt } from "@/lib/accounts/migration/contracts";
import { bindStructuredDeliveryQueue } from "@/lib/runtime/structuredDeliveryController";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { CodexAppServerHost, type CodexAppServerHostOptions } from "@/lib/runtime/codexAppServerHost";
import { adoptStructuredHostsAtStartup } from "@/lib/runtime/startup";
import { defaultStartHost } from "@/lib/runtime/structuredSpawn";
import { AgentRegistry } from "./registry";
import { beginLegacySpawnFixture } from "./registryTestFixtures";
import { launchedWorker, launchedWorkerFromRecords } from "./launchedWorker";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "launched-worker-"));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const launcher = { conversationId: "conversation_launcher" as const, notify: true };
const named = (agentRole: string | null = null) => ({ launcherConversationId: launcher.conversationId, agentRole });
const unnamed = (agentRole: string | null = null) => ({ launcherConversationId: null, agentRole });

test("a launcher or a delegated depth makes a worker; a person's launch and a seat do not", () => {
  for (const [facts, expected] of [
    // A launch through the MCP is recorded at depth 0 beside its launcher.
    [{ delegationDepth: 0, launcher }, named()],
    [{ delegationDepth: 2, launcher, agentRole: "builder" }, named("builder")],
    [{ delegationDepth: 1, agentRole: "reviewer" }, unnamed("reviewer")],
    // A person starts a role preset, or a chat beside another conversation.
    [{ delegationDepth: 0 }, null],
    [{ delegationDepth: 0, agentRole: "builder" }, null],
    [{ delegationDepth: 0, parentConversationId: "conversation_parent" }, null],
    // Records older than the recorded depth.
    [{ delegationDepth: null, parentConversationId: "conversation_parent" }, unnamed()],
    [{ delegationDepth: null }, null],
    [{}, null],
    [{ delegationDepth: 1, launcher, agentRole: "orchestrator" }, null],
  ] as const) expect(launchedWorker(facts), JSON.stringify(facts)).toEqual(expected);
});

test("a conversation's birth record outlives a successor receipt without a launcher", () => {
  const conversation = { agentRole: null, delegationDepth: 0, launcher, generations: [] };
  expect(launchedWorkerFromRecords(conversation, { delegationDepth: 0, launcher: null })).toEqual(named());
  expect(launchedWorkerFromRecords(null, { delegationDepth: 0, launcher })).toEqual(named());
  expect(launchedWorkerFromRecords(null, null)).toBeNull();
});

const operator = { kind: "operator" as const };
const stage = { kind: "container" as const, container: "pipeline" as const, containerId: "pipeline_worker", creatorConversationId: null };
for (const [name, launch, expected] of [
  ["an agent's child", { origin: operator, role: "deployer", launcher }, named("deployer")],
  ["an issue reporter", { origin: operator, role: "issue-reporter", launcher }, named("issue-reporter")],
  ["a maintainer", { origin: operator, role: "maintainer", launcher }, named("maintainer")],
  ["a pipeline stage", { origin: stage, role: "builder", launcher: null }, unnamed("builder")],
  ["a person's own launch", { origin: operator, role: "builder", launcher: null }, null],
  ["a seat another agent started", { origin: operator, role: "orchestrator", launcher }, null],
] as const) test(`every path that starts a Codex host recognizes ${name}`, async () => {
  const cwd = fs.mkdtempSync(path.join(sandbox, "host-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const launchProfile = emptyLaunchProfile({ cwd });
  const account = { engine: "codex" as const, accountId: "account-a", kind: "managed" as const, home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" as const } };
  const seen: Record<string, CodexAppServerHostOptions["launchedWorker"]> = {};
  let current = "";
  const capture = async (options: CodexAppServerHostOptions) => { seen[current] = options.launchedWorker; throw new Error("captured launch"); };
  const start = spyOn(CodexAppServerHost, "start").mockImplementation(capture);
  const adopt = spyOn(CodexAppServerHost, "adopt").mockImplementation(async (_id, options) => capture(options));
  const structured = process.env.LLV_STRUCTURED_HOSTS;
  try {
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", launchProfile, ...launch });
    if (begun.kind !== "created") throw new Error("launch receipt missing");
    const host = (receipt: typeof begun.receipt, transcript?: string) => defaultStartHost({ engine: "codex", registry, receipt, account,
      spec: { command: "codex", engine: "codex", cwd, windowName: "worker", transcript, launchProfile }, "prompt": "", client: {} as RuntimeHostClient }, "fixture-capability");
    current = "fresh";
    await expect(host(begun.receipt)).rejects.toThrow("captured launch");

    const sessionId = ["11111111", "1111", "4111", "8111", "111111111111"].join("-");
    const transcript = path.join(cwd, `rollout-${sessionId}.jsonl`);
    fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd } }) + "\n");
    registry.completeSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId }, artifactPath: transcript, cwd, accountId: account.accountId,
      launchProfile, status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });

    current = "restart";
    await adoptStructuredHostsAtStartup({ registry, client: null, orchestratorSeats: () => [], refreshTranscriptState: async () => {},
      resolveCodexOwner: () => null, adoptClaude: async () => [], adopt: async (store, optionsFor) => {
        const options = await optionsFor(store.readOnlySnapshot().entries[`codex:${sessionId}`]!);
        seen[current] = options.launchedWorker;
        options.releaseCleanup?.();
        return [];
      } });

    current = "migration";
    process.env.LLV_STRUCTURED_HOSTS = "1";
    const nativeId = ["22222222", "2222", "4222", "8222", "222222222222"].join("-");
    const moved = path.join(cwd, `${nativeId}.jsonl`);
    fs.writeFileSync(moved, JSON.stringify({ type: "session_meta", payload: { id: nativeId } }) + "\n");
    const provider = new RegisteredSuccessorProvider({ registry, accounts: { resolveSpawn: () => account, resolveTranscriptOwner: () => account },
      startCodex: async () => { throw new Error("unexpected metadata client"); }, claudeStatus: async () => ({ loggedIn: false }), now: () => "2026-12-22T00:00:00.000Z" });
    await expect(provider.publishHost({ operationId: "worker-migration", nativeId, path: moved, continuityPaths: [], historyHash: "history",
      host: { kind: "codex-app-server", identity: nativeId, epoch: 1, verifiedAt: "2026-12-22T00:00:00.000Z" } } as ProviderReceipt,
    { engine: "codex", conversationId: begun.receipt.conversationId, targetAccountId: account.accountId, launchProfile })).rejects.toThrow("captured launch");

    current = "resumed";
    const resumed = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", launchProfile, purpose: "resume-successor",
      conversationId: begun.receipt.conversationId, expectedArtifactPath: transcript });
    if (resumed.kind !== "created") throw new Error("resume receipt missing");
    await expect(host(resumed.receipt, transcript)).rejects.toThrow("captured launch");

    expect(seen).toEqual({ fresh: expected, restart: expected, migration: expected, resumed: expected });
  } finally {
    start.mockRestore(); adopt.mockRestore();
    if (structured === undefined) delete process.env.LLV_STRUCTURED_HOSTS;
    else process.env.LLV_STRUCTURED_HOSTS = structured;
    await bindStructuredDeliveryQueue([]);
    registry.close();
  }
});
