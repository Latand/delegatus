import { beforeEach, afterEach } from "bun:test";
import type { AgentRegistry as QuotaRegistry } from "@/lib/agent/registry";
import { expect, test, tickPipelines, loadPipelines, savePipelines, LIMITED_ACCOUNT, SPARE_ACCOUNT, stageTranscript, readFixtures, providerRecoveryHarness, failedReceipt, AgentRegistry, harness, create, ProjectAccountRefusedError, setAgentRegistryForTests, fs, path, os } from "./engine.fixture";

const TIMEOUT = "delivery was started and the structured host did not answer; whether it reached the recipient is unverified: Claude delivery confirmation timed out; outcome is uncertain";

let quota: QuotaRegistry;
let quotaRoot: string;
beforeEach(() => {
  quotaRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-limit-"));
  quota = new AgentRegistry(path.join(quotaRoot, "registry.json"));
  setAgentRegistryForTests(quota);
});
afterEach(() => {
  setAgentRegistryForTests(null);
  quota.close();
  fs.rmSync(quotaRoot, { recursive: true, force: true });
});

test("a live first-turn timeout is recovered from its native limit artifact", async () => {
  const h = harness();
  const spawn = h.ports.spawnAgent;
  const fixtures: Record<string, string> = {};
  readFixtures(h, fixtures);
  let receipt: ReturnType<typeof h.ports.spawnReceipt> = null;
  h.ports.spawnReceipt = id => receipt?.launchId === id ? receipt : null;
  h.ports.spawnAgent = async (input, reserved) => {
    const result = await spawn(input, reserved);
    if (result.accountId === SPARE_ACCOUNT) return result;
    const file = stageTranscript("claude-live-limit", [{ type: "assistant", timestamp: h.ports.now(),
      isApiErrorMessage: true, error: "rate_limit", message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence",
        content: [{ type: "text", text: "You've hit your weekly limit · resets 10pm (UTC)" }] } }]);
    fixtures[result.transcript!] = file;
    receipt = { ...failedReceipt(result.launchId, result.conversationId, TIMEOUT), "transcript": result.transcript, accountId: result.accountId };
    h.setConversationActive(false);
    throw new Error(TIMEOUT);
  };
  h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
  h.ports.resolveProjectSpawn = (_engine, request) => ({ kind: "available", account: { engine: "claude",
    accountId: request.unavailableIds?.includes(LIMITED_ACCOUNT) ? SPARE_ACCOUNT : LIMITED_ACCOUNT,
    kind: "managed", home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" } } });
  await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait?.limitOnly).toBe(true);
  expect(h.spawnInputs).toHaveLength(1);
  await tickPipelines([], h.ports);
  const attempts = loadPipelines()[0]!.runs[0]!.attempts;
  expect(attempts).toHaveLength(1);
  expect(attempts[0]!.providerWait?.condition.kind).toBe("usage_limit");
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
});

test.each(["running", "spawning", "completed", "earlier-transport"] as const)("a Claude limit-only first turn overrides %s delivery uncertainty and stops the stage", async state => {
  const f = await providerRecoveryHarness("claude", "rate_limit", "You've hit your weekly limit", 3600_000);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.state = state === "spawning" ? "spawning" : "running";
  if (state === "earlier-transport") attempt.providerRecoveryBudget = { tries: 1, startedAt: f.h.ports.now(), engine: "claude" };
  savePipelines([lane]);
  const file = stageTranscript("claude-first-limit", [{ type: "assistant", timestamp: f.h.ports.now(),
    isApiErrorMessage: true, error: "rate_limit", message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence",
      content: [{ type: "text", text: "You've hit your weekly limit · resets 10pm (UTC)" }] } }]);
  readFixtures(f.h, { "/codex/stage-1.jsonl": file });
  f.h.ports.spawnReceipt = id => ["running", "spawning"].includes(state) && id === attempt.launchId ? { ...failedReceipt(id, attempt.conversationId!, TIMEOUT),
    "transcript": attempt.agentPath, accountId: LIMITED_ACCOUNT } : null;
  f.h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
  f.h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine: "claude", accountId: SPARE_ACCOUNT,
    kind: "managed", home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" } } });
  await tickPipelines([], f.h.ports);
  if (state === "spawning") await tickPipelines([], f.h.ports);
  const after = loadPipelines()[0]!;
  expect(after.runs[0]!.attempts[0]!.error).toContain("Usage limit reached");
  expect(after.runs[0]!.attempts).toHaveLength(1);
  const reopened = new AgentRegistry(quota.filename);
  const observation = reopened.quotaObservations("claude").find(item => item.accountId === LIMITED_ACCOUNT);
  reopened.close();
  expect(observation?.limits?.weekly?.usedPercent).toBe(100);
  expect(observation?.provenance.source).toBe("transcript");
  await tickPipelines([], { ...f.h.ports });
  expect(f.h.spawnInputs).toHaveLength(1);
});

test.each([false, true])("a Claude limit-only first turn with no spare holds without delivery or relaunch across its reset, pinned=%s", async pinned => {
  const f = await providerRecoveryHarness("claude", "rate_limit", "You've hit your weekly limit", 3600_000, pinned);
  f.h.durableTurns.get("/codex/stage-1.jsonl")!.lastAgentOutputAt = null;
  await tickPipelines([], f.h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait?.resetsAt).toBe(f.resetsAt);
  expect(loadPipelines()[0]!.stateDetail).toContain("limit");
  expect(quota.quotaObservations("claude").find(item => item.accountId === LIMITED_ACCOUNT)?.limits?.weekly)
    .toMatchObject({ usedPercent: 100, resetsAt: f.resetsAt });
  expect(f.h.spawnInputs).toHaveLength(1);
  expect(f.sends).toHaveLength(0);
  f.advance(7200_000);
  await tickPipelines([], f.h.ports);
  expect(f.h.spawnInputs).toHaveLength(1);
  expect(f.sends).toHaveLength(0);
});

test("an exhausted Claude admission holds the stage before reservation with its reset", async () => {
  const h = harness();
  const reset = Math.floor(Date.parse(h.ports.now()) / 1000) + 3600;
  h.ports.spawnAgent = async () => { throw new ProjectAccountRefusedError({ kind: "exhausted", resetsAt: reset,
    allowedAccountIds: [LIMITED_ACCOUNT, SPARE_ACCOUNT] }, "claude", "project-fixture"); };
  await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  expect(lane.state).toBe("needs_decision");
  expect(attempt.launchId).toBeNull();
  expect(lane.stateDetail).toContain("Usage limit reached");
  expect(lane.stateDetail).toContain(new Date(reset * 1000).toISOString());
  expect(h.spawnInputs).toHaveLength(0);
});

test.each(["quoted", "busy", "worked", "newer-prompt", "receipt-raced", "generation-raced"] as const)("uncertain delivery keeps its receipt when limit evidence is %s", async kind => {
  const f = await providerRecoveryHarness("claude", "rate_limit", "You've hit your weekly limit", 3600_000);
  const lane = loadPipelines()[0]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.state = "spawning";
  savePipelines([lane]);
  const records: Record<string, unknown>[] = [{ type: "assistant", timestamp: f.h.ports.now(), isApiErrorMessage: kind !== "quoted", error: kind === "busy" ? "overloaded_error" : "rate_limit",
    message: { role: "assistant", model: kind === "quoted" ? "claude" : "<synthetic>", stop_reason: kind === "busy" ? null : "stop_sequence",
      content: [{ type: "text", text: "You've hit your weekly limit · resets 10pm (UTC)" }] } }];
  if (kind === "worked") records.unshift({ type: "assistant", timestamp: f.h.ports.now(), message: { role: "assistant", model: "claude",
    stop_reason: null, content: [{ type: "tool_use", id: "fixture-read", name: "Read", input: {} }] } });
  if (kind === "newer-prompt") records.push({ type: "user", timestamp: f.h.ports.now(), message: { role: "user", content: "Continue" } });
  const file = stageTranscript("claude-limit-negative", records);
  readFixtures(f.h, { "/codex/stage-1.jsonl": file });
  const read = f.h.ports.durableTurnEvidence;
  let raced = false;
  f.h.ports.durableTurnEvidence = async (...args) => { const result = await read(...args); raced = kind === "receipt-raced" || kind === "generation-raced"; return result; };
  f.h.ports.spawnReceipt = id => ({ ...failedReceipt(id, attempt.conversationId!, TIMEOUT),
    state: kind === "receipt-raced" && raced ? "completed" : "failed", currentGeneration: !(kind === "generation-raced" && raced),
    "transcript": attempt.agentPath, accountId: LIMITED_ACCOUNT });
  await tickPipelines([], f.h.ports);
  const after = loadPipelines()[0]!;
  expect(after.runs[0]!.attempts).toHaveLength(1);
  expect(after.runs[0]!.attempts[0]!.providerWait).toBeUndefined();
  expect(f.h.spawnInputs).toHaveLength(1);
  expect(quota.quotaObservations("claude")).toEqual([]);
});
