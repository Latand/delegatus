import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BINDINGS_SOURCE } from "@/lib/accounts/accountsStore";
import { seedAccountRegistry, seedAccountSource } from "@/lib/accounts/accountsStoreFixture";
import { codexAccountsRoot } from "@/lib/accounts/codex";
import { accountManager } from "@/lib/accounts/manager";
import { AgentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests } from "@/lib/agent/registry";
import { readAnswerRecord } from "./answers";
import { readConversations, releaseConversation, releaseConversationAsync, reserveChainConversation, sweepConversations } from "./conversations";
import { requestSchema } from "./protocol";
import { contextRequest } from "./request.fixture";
import { runClaimedRequest } from "./runner";
import { newTargetSettings, updateRelayStore, type PairedRelay } from "./store";
import { setRelaySwitch } from "./switches";
import { startTestRelay } from "./testRelay";

const now = Date.parse("2026-10-06T12:00:00Z");
const preferred = "relay-preferred";
const spare = "relay-spare";
const stale = "relay-stale";
const outside = "relay-outside";
const project = "project-fixture";
const sessionId = "00000000-0000-0000-0000-000000000001";
const reply = { action: "reply", text: "Fixture answer", reply_to: null };
const previous = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CODEX_HOME: process.env.LLV_CODEX_HOME };
let root: string | undefined;

afterEach(() => {
  if (root) sweepConversations([], []);
  closeAgentRegistryForTests();
  setSystemTime();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function observation(accountId: string, usedPercent: number, ageMs = 1_000) {
  const observedAt = new Date(now - ageMs).toISOString();
  return {
    engine: "codex" as const, accountId, authenticated: true, observedAt, authCheckedAt: observedAt,
    bootId: "relay-fixture-boot", provenance: { source: "live" as const, reason: null, staleSince: null },
    limits: { session: { usedPercent: 10, resetsAt: now / 1_000 + 3_600 },
      weekly: { usedPercent, resetsAt: now / 1_000 + 86_400 }, plan: "max",
      capturedAt: (now - ageMs) / 1_000 },
  };
}

function setup(preferredUsage: number, spareUsage: number, expectedAccount: string | null) {
  setSystemTime(new Date(now));
  const directory = root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-guest-routing-"));
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  process.env.LLV_CODEX_HOME = path.join(directory, "default");
  const accounts = [preferred, spare, stale, outside];
  seedAccountRegistry("codex", { version: 1, active: outside, legacyHidden: true, accounts: accounts.map(id => ({
    id, label: id, kind: "managed", createdAt: now,
  })), retired: [] });
  for (const id of accounts) {
    const home = path.join(codexAccountsRoot(), id);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, "auth.json"), "{}");
    fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-sol" }] }));
  }
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [preferred, spare, stale].map(accountId => ({
    engine: "codex", project, accountId, createdAt: new Date(now).toISOString(), fallback: accountId === spare,
  })) });
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  registry.setEngineRouting("codex", outside);
  registry.recordQuotaObservations([
    observation(preferred, preferredUsage), observation(spare, spareUsage),
    observation(stale, 1, 301_000), observation(outside, 0),
  ]);
  setRelaySwitch("chain_conversations", true);
  const command = path.join(directory, "answer");
  const launches = path.join(directory, "launches.jsonl");
  fs.writeFileSync(command, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
const prompt = await Bun.stdin.text();
const account = path.basename(path.dirname(fs.readlinkSync(path.join(process.env.CODEX_HOME, "auth.json"))));
fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ account, args, prompt }) + "\\n");
if (account !== ${JSON.stringify(expectedAccount)}) process.exit(1);
if (!args.includes("--ephemeral")) {
  const sessions = path.join(process.env.CODEX_HOME, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "rollout-fixture-" + ${JSON.stringify(sessionId)} + ".jsonl"), "fixture");
  console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(sessionId)} }));
}
await Bun.write(args[args.indexOf("--output-last-message") + 1], JSON.stringify(${JSON.stringify(reply)}));
`, { mode: 0o700 });
  return {
    command, registry,
    launches: (): { account: string; args: string[]; prompt: string }[] => fs.existsSync(launches)
      ? fs.readFileSync(launches, "utf8").trim().split("\n").map(line => JSON.parse(line))
      : [],
  };
}

function pairing(origin: string, targetProject: string | null = project): PairedRelay {
  const relay: PairedRelay = { id: "fixture-relay", origin, api_base: `${origin}/v1`, name: "Fixture", description: "",
    credential: "x".repeat(43), owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    pairedAt: new Date(now).toISOString(), paused: false, limits: { max_wait_s: 25, max_response_bytes: 1048576, max_answer_chars: 4000 },
    targets: [{ ...newTargetSettings({ target_id: contextRequest.target_id, name: "Fixture", answered_by: "install", fallback: "service" }),
      enabled: true, engine: "codex", model: "gpt-6-sol", project: targetProject, ownerTier: true, memberLimitPerHour: null }],
  };
  updateRelayStore(store => ({ ...store, relays: [relay] }));
  return relay;
}

function turn(id: string, key: string, parent: string | null = null, guest = false) {
  return requestSchema.parse({
    ...contextRequest, request_id: id, claimed_at: new Date(now).toISOString(), chat: { key: "fixture_chat_key_0001" },
    ...(guest ? { delivery: "guest", answer: { ...contextRequest.answer, progress: "none" } } : {}),
    input: { ...contextRequest.input, tools: [], respond_to: id,
      requester: { ...contextRequest.input.requester, key, is_admin: false, can_restrict_members: false },
      conversation: [{ ...contextRequest.input.conversation[0], id, reply_to: parent, author: { key, name: "Participant", self: false },
        text: "Fixture question" }],
    },
  });
}

for (const scenario of [
  { name: "rotates a weekly-exhausted preference past a stale primary to an allowed fallback", preferredUsage: 100, spareUsage: 20, saved: preferred, expected: spare },
  { name: "keeps an eligible saved preference with less headroom", preferredUsage: 20, spareUsage: 95, saved: spare, expected: spare },
  { name: "declines with exhausted and stale accounts in the project pool", preferredUsage: 100, spareUsage: 100, saved: preferred, expected: null },
  { name: "uses fresh quota from the listed accounts when the target has no project", preferredUsage: 100, spareUsage: 100, saved: preferred, expected: outside, unbound: true },
]) {
  test(scenario.name, async () => {
    const fixture = setup(scenario.preferredUsage, scenario.spareUsage, scenario.expected);
    const completions: unknown[] = [];
    const service = await startTestRelay((req, body) => {
      if (req.url?.endsWith("/complete")) completions.push(body);
      return { body: { status: "accepted", duplicate: false } };
    });
    try {
      const relay = pairing(service.origin, scenario.unbound ? null : project);
      const target = relay.targets[0]!;
      const other = reserveChainConversation(relay, target, turn("other", "member-two"), "member")!;
      releaseConversation(other.id, { accountId: outside });
      const chain = reserveChainConversation(relay, target, turn("root", "member-one"), "member")!;
      releaseConversation(chain.id, { accountId: scenario.saved });
      const input = turn("next", "member-one", "root");
      const completion = await runClaimedRequest(relay, input, undefined, { leaseWorker: false, command: fixture.command, timeoutMs: 2_000 });
      expect(fixture.launches().map(run => run.account)).toEqual(scenario.expected ? [scenario.expected] : []);
      expect(completion).toMatchObject(scenario.expected ? { outcome: "answered", answer: reply } : { outcome: "declined", reason: "no_capacity" });
      expect(completions).toEqual([completion]);
      expect(readAnswerRecord(relay.id, target.id, input.request_id)).toMatchObject({
        requester: { key: "member-one", is_owner: false }, delivery: "accepted",
      });
      expect(readConversations().find(row => row.id === chain.id)).toMatchObject({
        requesterKey: "member-one", authority: "member", state: "idle", runningRequestId: null,
        accountId: scenario.expected ?? scenario.saved,
      });
      expect(readConversations().find(row => row.id === other.id)).toMatchObject({ requesterKey: "member-two", accountId: outside });
    } finally { await service.close(); }
  });
}

for (const late of [false, true])
test(`isolated guest delivery keeps the spare separate from another requester's chain on ${late ? "late" : "early"} exhaustion`, async () => {
  const fixture = setup(late ? 20 : 100, 20, spare);
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const original = accountManager.resolveHeadlessSpawn;
  const select = spyOn(accountManager, "resolveHeadlessSpawn").mockImplementation((...args) => {
    // An isolated turn first names an account at the final launch check.
    if (late && args[1] === preferred) fixture.registry.recordQuotaObservation(observation(preferred, 100, 0));
    return original(...args);
  });
  try {
    const relay = pairing(service.origin);
    const target = relay.targets[0]!;
    const chain = reserveChainConversation(relay, target, turn("other", "member-two"), "member")!;
    releaseConversation(chain.id, { accountId: outside, sessionId });
    const before = readConversations();
    const input = turn("next", "member-one", "other", true);
    const completion = await runClaimedRequest(relay, input, undefined, { leaseWorker: false, command: fixture.command, timeoutMs: 2_000 });
    expect(completion).toMatchObject({ outcome: "answered", answer: reply });
    expect(completions).toEqual([completion]);
    expect(fixture.launches()).toHaveLength(1);
    expect(fixture.launches()[0]?.account).toBe(spare);
    expect(fixture.launches()[0]?.args).toContain("--ephemeral");
    expect(fixture.launches()[0]?.args).not.toContain("resume");
    expect(fixture.launches()[0]?.prompt).toContain("Fixture question");
    expect(readAnswerRecord(relay.id, target.id, input.request_id)).toMatchObject({
      requester: { key: "member-one", is_owner: false }, delivery: "accepted",
    });
    expect(readConversations()).toEqual(before);
  } finally { select.mockRestore(); await service.close(); }
});

for (const scenario of [
  { name: "launches the allowed spare", preferredUsage: 20, exhaust: preferred, expected: spare },
  { name: "declines when the spare also runs out", preferredUsage: 100, exhaust: spare, expected: null },
  { name: "rechecks the spare before starting it", preferredUsage: 20, exhaust: preferred, expected: null, exhaustBoth: true },
]) test(`a fresh probe before the guest process starts ${scenario.name}`, async () => {
  const fixture = setup(scenario.preferredUsage, 20, scenario.expected);
  const service = await startTestRelay(() => ({ body: { status: "accepted", duplicate: false } }));
  const original = accountManager.resolveHeadlessSpawn;
  let reservedSelections = 0;
  const select = spyOn(accountManager, "resolveHeadlessSpawn").mockImplementation((...args) => {
    const result = original(...args);
    if (!readConversations().some(row => row.runningRequestId === "next")) return result;
    if (++reservedSelections === 2) {
      fixture.registry.recordQuotaObservation(observation(scenario.exhaust, 100, 0));
    } else if (reservedSelections === 3 && scenario.exhaustBoth) {
      fixture.registry.recordQuotaObservation(observation(spare, 100, 0));
    }
    return result;
  });
  try {
    const relay = pairing(service.origin);
    const chain = reserveChainConversation(relay, relay.targets[0]!, turn("root", "member-one"), "member")!;
    releaseConversation(chain.id, { accountId: preferred });
    const input = turn("next", "member-one", "root");
    expect(await runClaimedRequest(relay, input, undefined, { leaseWorker: false, command: fixture.command, timeoutMs: 2_000 }))
      .toMatchObject(scenario.expected ? { outcome: "answered", answer: reply } : { outcome: "declined", reason: "no_capacity" });
    expect(reservedSelections).toBe(scenario.exhaust === preferred ? 4 : 3);
    expect(fixture.launches().map(run => run.account)).toEqual(scenario.expected ? [spare] : []);
    expect(readConversations().find(row => row.id === chain.id)).toMatchObject({
      accountId: scenario.expected ?? preferred, state: "idle", runningRequestId: null,
    });
  } finally { select.mockRestore(); await service.close(); }
});

test("a guest completion cannot replace a successor's binding", async () => {
  const fixture = setup(100, 20, spare);
  const service = await startTestRelay(async req => {
    if (req.url?.endsWith("/complete")) {
      const row = readConversations().find(item => item.runningRequestId === "next")!;
      await releaseConversationAsync(row.id, { accountId: outside, state: "running", runningRequestId: "successor" }, Date.now() + 5_000, "next");
    }
    return { body: { status: "accepted", duplicate: false } };
  });
  try {
    const relay = pairing(service.origin);
    const chain = reserveChainConversation(relay, relay.targets[0]!, turn("root", "member-one"), "member")!;
    releaseConversation(chain.id, { accountId: preferred });
    const input = turn("next", "member-one", "root");
    expect(await runClaimedRequest(relay, input, undefined, { leaseWorker: false, command: fixture.command, timeoutMs: 2_000 }))
      .toMatchObject({ outcome: "answered", answer: reply });
    expect(fixture.launches().map(run => run.account)).toEqual([spare]);
    expect(readConversations().find(row => row.id === chain.id)).toMatchObject({
      requesterKey: "member-one", accountId: outside, state: "running", runningRequestId: "successor",
    });
  } finally { await service.close(); }
});
