import { grantQueueWorkspace } from "@/test-helpers/queueWorkspace";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { continueAfterTierCut } from "@/lib/monitor/turboRuntime";
import { personMessageOrigin } from "@/lib/team/authorship";
import { resetTeamStoreForTests, teamStore, teamStoreFile } from "@/lib/team/store";
import { RuntimeJournal } from "@/runtime-host/journal";
import { createFakeDeliveryLedger, FakeEngineHost } from "./fixtures/fakeEngineHost";
import { interruptionObligationDirectory, interruptionObligationStore, recipientInterruptionEvidence } from "./interruptionObligations";
import { adoptStructuredHostsAtStartup } from "./startup";
import { projectHostedRestart, runtimeJournalClient } from "./startupRecipient.fixture";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { carryCutTurn, telegramWithheld, turnHasTeammateInput } from "./telegramAuthority";

const SESSION = "11111111-5555-0555-0555-111111111111";
const NUDGE = "Continue the interrupted turn from the transcript.";

type Cut = "restart" | "release" | "codex nudge";

/** One Codex conversation that holds the owner's Telegram grant, its turn cut
    by a Viewer restart. Only the engine host is fake. */
async function withCutTurn(cut: Cut, run: (f: {
  registry: AgentRegistry; client: ReturnType<typeof runtimeJournalClient>; id: `conversation_${string}`; artifactPath: string;
  send: (role: "owner" | "member", id: string) => void;
  /** A Viewer whose host runs `turn`, given these sends. */
  live: (turn: string | null, sends: () => void, connector?: boolean) => Promise<string[]>;
  restart: () => Promise<{ connector: boolean | null; writes: { text: string; teammate: boolean }[] }>;
}) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-cut-turn-telegram-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR);
  resetTeamStoreForTests();
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const artifactPath = path.join(directory, `${SESSION}.jsonl`);
  fs.writeFileSync(artifactPath, cut === "codex nudge" ? ""
    : `${JSON.stringify({ timestamp: new Date(Date.now() - 5_000).toISOString(), payload: { type: "task_started" } })}\n`);
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: directory, role: "orchestrator",
    origin: { kind: "operator" }, launchProfile: { mcpServers: ["viewer", "telegram"] } });
  if (begun.kind !== "created") throw new Error("spawn reservation failed");
  const key = { engine: "codex" as const, sessionId: SESSION };
  if (registry.settleSpawn(begun.receipt.launchId, { key, artifactPath, cwd: directory, accountId: "account", status: "idle",
    host: null, claimEpoch: 0, claimOwner: null, pendingAction: null }).kind !== "settled") throw new Error("spawn settlement failed");
  const { id, generations } = registry.conversationForPath(artifactPath)!;
  registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: "account", launchProfile: generations.at(-1)!.launchProfile,
    turn: { state: cut === "codex nudge" ? "unknown" : "busy", source: "lifecycle", terminalAt: null }, observedAt: new Date().toISOString() }]);
  registry.upsert({ ...registry.readOnlySnapshot().entries[`codex:${SESSION}`]!, status: "live", claimEpoch: 3,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:retained", process: null, eventCursor: 8, protocolVersion: "test",
      writerClaimEpoch: 3, activeTurnRef: "cut-turn", pendingAttention: [], activeFlags: [] } });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const client = runtimeJournalClient(journal);
  projectHostedRestart(journal, "codex", id, SESSION, directory, artifactPath);
  for (const role of ["owner", "member"] as const) teamStore().insertMember({ id: `m_${role}`, name: role, role, status: "active",
    color: "teal", telegram: null, createdAt: "2026-01-01T00:00:00.000Z", createdBy: "claim", revokedAt: null });
  grantQueueWorkspace(directory);
  const send = (role: "owner" | "member", operationId: string) => {
    // The order of every send route: authority first, then the command.
    teamStore().admitConversationMember(id, `m_${role}`);
    journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId: id, text: operationId,
      policy: "steer-or-queue", origin: personMessageOrigin({ kind: "member", memberId: `m_${role}` }) });
  };
  const live = async (turn: string | null, sends: () => void, connector = false) => {
    const host = new FakeEngineHost(createFakeDeliveryLedger());
    const health = host.health.bind(host);
    host.health = async () => ({ ...await health(), status: turn ? "active" : "idle", activeTurnRef: turn });
    await bindStructuredDeliveryQueue([{ key, host: Object.assign(host, { onStateChange: () => () => {}, telegramConnector: connector, supportsSteer: true }) }],
      { registry, client, hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
    sends();
    for (let pass = 0; pass < 4; pass += 1) await kickStructuredDeliveryQueue();
    await bindStructuredDeliveryQueue([], { registry, client: null });
    return host.ledger.writes.map(write => write.id);
  };
  const restart = async () => {
    // The next Viewer reads authorship from disk.
    resetTeamStoreForTests();
    if (cut === "release") interruptionObligationStore(interruptionObligationDirectory(registry.filename)).record({ conversationId: id,
      engine: "codex", hostKey: `codex:${SESSION}`, path: artifactPath, owner: null, claimEpoch: 3, turnRef: "cut-turn", boundary: "viewer-release",
      reason: "viewer-release", checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null });
    const ledger = createFakeDeliveryLedger();
    let connector = null as boolean | null;
    await adoptStructuredHostsAtStartup({ registry, client, adoptClaude: async () => [],
      // One pass per restart: a re-probe left behind would outlive the fixture's journal.
      schedule: () => ({ unref() {} }),
      resolveCodexOwner: () => ({ home: directory, kind: "managed" }),
      adopt: async (store, optionsFor) => {
        const options = await optionsFor(store.readOnlySnapshot().entries[`codex:${SESSION}`]!);
        connector = options.validateTelegramGrant!() !== "withheld";
        return [{ key, host: Object.assign(new FakeEngineHost(ledger), { onStateChange: () => () => {}, telegramConnector: connector }) as never }];
      } });
    for (let pass = 0; pass < 6; pass += 1) await kickStructuredDeliveryQueue();
    return { connector, writes: ledger.writes.map(write => ({ text: write.text ?? "", teammate: write.origin?.teammate === true })) };
  };
  try { await run({ registry, client, id, artifactPath, send, live, restart }); }
  finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close(); registry.close(); resetTeamStoreForTests();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const continuation = (cut: Cut) => cut === "codex nudge" ? NUDGE : expect.stringMatching(/resume that turn/i);

test.each(["restart", "release", "codex nudge"] as const)("a teammate's cut turn resumes without the owner's Telegram after the owner steered into it (%s)", async cut =>
  withCutTurn(cut, async f => {
    teamStore().admitConversationMember(f.id, "m_member");
    expect(await f.live("cut-turn", () => f.send("owner", "owner-steer"))).toEqual(["owner-steer"]);
    const lookup = (id: string) => f.registry.conversation(id as never);
    expect(telegramWithheld(lookup, f.id)).toBe(false);
    expect(await f.restart()).toEqual({ connector: false, writes: [{ text: continuation(cut), teammate: true }] });
    // The owner's next own message restores it, while the resumed turn keeps its author.
    expect(telegramWithheld(lookup, f.id)).toBe(true);
    teamStore().admitConversationMember(f.id, "m_owner");
    expect([telegramWithheld(lookup, f.id), turnHasTeammateInput(lookup, f.id)]).toEqual([false, true]);
    // Asking about the same cut again keeps its answer and the owner's authority.
    const cuts = recipientInterruptionEvidence(interruptionObligationDirectory(f.registry.filename), [f.id]).records;
    expect(cuts).toHaveLength(cut === "codex nudge" ? 0 : 1);
    for (const { id } of cuts) expect([carryCutTurn(lookup, f.id, id), telegramWithheld(lookup, f.id)]).toEqual([true, false]);
  }));

test.each(["restart", "release", "codex nudge"] as const)("a cut turn only the owner drove resumes with Telegram after a teammate's earlier turn (%s)", async cut =>
  withCutTurn(cut, async f => {
    expect(await f.live(null, () => f.send("member", "teammate-turn"))).toEqual(["teammate-turn"]);
    expect(await f.live(null, () => f.send("owner", "owner-turn"))).toEqual(["owner-turn"]);
    expect(await f.live("cut-turn", () => f.send("owner", "owner-steer"))).toEqual(["owner-steer"]);
    expect(await f.restart()).toEqual({ connector: true, writes: [{ text: continuation(cut), teammate: false }] });
  }));

test.each(["teammate", "owner"] as const)("Turbo's continuation of the %s's cut turn keeps its authority across a restart", async whose =>
  withCutTurn("codex nudge", async f => {
    await f.live(null, () => f.send(whose === "owner" ? "owner" : "member", "opening-turn"));
    expect(await f.live("cut-turn", () => f.send("owner", "owner-steer"))).toEqual(["owner-steer"]);
    const resume = () => continueAfterTierCut(f.id, "turbo-cut:continue", { registry: () => f.registry, client: () => f.client, enabled: () => true, kick: async () => {} });
    await resume();
    const lookup = (id: string) => f.registry.conversation(id as never);
    expect(telegramWithheld(lookup, f.id)).toBe(whose === "teammate");
    /* The sweep repeating its request does not undo the owner's later message. */
    teamStore().admitConversationMember(f.id, "m_owner");
    await resume();
    expect(telegramWithheld(lookup, f.id)).toBe(false);
    if (whose === "teammate") teamStore().admitConversationMember(f.id, "m_member");
    const { connector, writes } = await f.restart();
    expect([connector, writes.filter(write => write.text.includes("(Turbo)"))]).toEqual([whose === "owner",
      [{ text: expect.any(String), teammate: whose === "teammate" }]]);
  }));

test("the owner's turn on the connector's host stays theirs while a teammate's message waits", async () =>
  withCutTurn("restart", async f => {
    expect(await f.live("cut-turn", () => { f.send("member", "teammate-waits"); f.send("owner", "owner-steer"); }, true)).toEqual(["owner-steer"]);
    expect(teamStore().turnTeammate(f.id)).toBeNull();
    // The waiting message holds the continuation back; the host still starts as the owner's.
    expect(await f.restart()).toEqual({ connector: true, writes: [] });
  }));

test("a teammate's steer into the owner's turn stays with it when the owner writes last", async () =>
  withCutTurn("restart", async f => {
    expect(await f.live(null, () => f.send("owner", "owner-turn"))).toEqual(["owner-turn"]);
    expect(await f.live("cut-turn", () => { f.send("member", "teammate-steer"); f.send("owner", "owner-steer"); })).toEqual(["teammate-steer", "owner-steer"]);
    expect(await f.restart()).toEqual({ connector: false, writes: [{ text: continuation("restart"), teammate: true }] });
  }));

test("an installation seat's cut turn resumes with Telegram whoever wrote", async () =>
  withCutTurn("restart", async f => {
    const seat = { project: "telegram-seat", clientRequestId: "seat-intent", conversationId: f.id };
    teamStore().insertWorkspace({ id: "w_fixture", name: "Fixture", nameKey: "fixture", color: "teal", createdAt: "2026-01-01T00:00:00.000Z", createdBy: "m_owner", updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(beginOrchestratorSeatIntent({ ...seat, mandate: "Own the board", mode: "existing" }).kind).toBe("begun");
    expect(completeOrchestratorSeatIntent({ ...seat, path: f.artifactPath }).kind).toBe("activated");
    teamStore().admitConversationMember(f.id, "m_member");
    await f.live("cut-turn", () => f.send("owner", "owner-steer"), true);
    // Its connector proves nothing about who gave the turn input, should it leave the seat.
    expect(teamStore().turnTeammate(f.id)).toBe("m_member");
    expect(await f.restart()).toEqual({ connector: true, writes: [{ text: expect.any(String), teammate: false }] });
  }));

test("a cut turn whose authorship is unrecorded or unreadable resumes without Telegram", async () => {
  await withCutTurn("restart", async f => {
    // Written before turns kept their authorship: only the feed names the teammate.
    teamStore().recordMessageAuthor({ clientMessageId: "teammate-old", conversationId: f.id, memberId: "m_member", at: "2026-01-01T00:00:00.000Z", textDigest: null });
    await f.live("cut-turn", () => f.send("owner", "owner-steer"));
    expect(await f.restart()).toMatchObject({ connector: false, writes: [{ teammate: true }] });
  });
  await withCutTurn("restart", async f => {
    teamStore().admitConversationMember(f.id, "m_owner");
    resetTeamStoreForTests();
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${teamStoreFile()}${suffix}`, { force: true });
    fs.writeFileSync(teamStoreFile(), "not a database");
    // It waits for the store: a teammate's input is never written unrecorded.
    expect(await f.restart()).toEqual({ connector: false, writes: [] });
  });
});
