import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { NextRequest } from "next/server";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";

/* The composer's queue route and the team (sign-in-and-team §7.1): a queued
   message is a message. In team mode it needs a member and, once the host
   admits it, is stamped with them under the key its delivered record names;
   a refused admission leaves no author and no event. The suite owns its state
   directory (AGENTS.md). */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-queue-team-"));
const previousState = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(sandbox, "state");

const { RuntimeJournal } = await import("@/runtime-host/journal");
const { handleNativeQueue } = await import("./nativeQueueHttp");
const { nativeQueueDeliveryKey } = await import("./deliveryDedup");
const { conversationMessageSenders, messageSenders } = await import("@/lib/team");
const { claimInstall, createInvite, redeemJoin } = await import("@/lib/team/members");
const { MEMBER_COOKIE } = await import("@/lib/team/sessions");
const { existingTeamStore, resetTeamStoreForTests, teamStore, teamStoreFile, TeamStore } = await import("@/lib/team/store");
type RuntimeHostClient = import("./client").RuntimeHostClient;
type NativeQueueCommand = import("./nativeQueueContracts").NativeQueueCommand;
type RuntimeJournalType = InstanceType<typeof RuntimeJournal>;

const DESKTOP = { surface: "desktop" as const, browser: "chrome" as const };
const conversationId = "conversation_queue_team";
const binding = { threadId: "thread-team", accountId: "account-a" };

function makeJournal(options: { session?: boolean } = {}): RuntimeJournalType {
  const journal = new RuntimeJournal(":memory:", { structuredHosts: true });
  if (options.session !== false) {
    journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: binding.threadId }, hostKind: "codex-app-server",
      host: "hosted", turn: "running", activeTurnId: "active-a", accountId: binding.accountId,
      capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
    } });
  }
  return journal;
}

function post(body: Record<string, unknown>, journal: RuntimeJournalType, cookie?: string, headers: Record<string, string> = {}) {
  return handleNativeQueue(new NextRequest("http://localhost/api/runtime/queue", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", ...(cookie ? { cookie: `${MEMBER_COOKIE}=${cookie}` } : {}), ...headers },
    body: JSON.stringify(body),
  }), {
    client: () => ({
      command: async (command: NativeQueueCommand) => {
        if (cookie && (command.action === "add" || command.action === "update")) {
          expect(existingTeamStore()!.latestConversationMember(command.conversationId)).not.toBeNull();
        }
        return journal.executeOperation(command);
      },
      nativeQueueRead: async (id: string) => journal.nativeQueueRead(id),
    }) as unknown as RuntimeHostClient,
    enabled: () => true,
    kick: () => {},
    admitImages: () => ({ images: [], error: null }),
    storeImages: () => [],
  });
}

const add = (key: string, text: string) => ({ conversationId, idempotencyKey: key, action: "add", text, binding });
const sentEvents = () => existingTeamStore()!.events({ limit: 10, actions: ["message.sent"] });

beforeEach(() => {
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${Math.random().toString(36).slice(2)}`);
  resetTeamStoreForTests();
  setCallerConversationResolverForTests(() => "conversation_agent");
});

afterEach(() => { resetTeamStoreForTests(); setCallerConversationResolverForTests(null); });

afterAll(() => {
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test("without a team a queued message is admitted as before and no team file appears", async () => {
  const response = await post(add("solo-queue-1", "after this turn, rerun the gate"), makeJournal());
  expect(response.status).toBe(202);
  expect(fs.existsSync(teamStoreFile())).toBe(false);
});

test("in a team a queued message without a member session is refused before admission", async () => {
  claimInstall(teamStore(), "Mira", DESKTOP);
  const journal = makeJournal();
  const response = await post(add("anon-queue-1", "after this turn, rerun the gate"), journal);
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "sign in required", code: "member_required" });
  expect(journal.nativeQueueRead(conversationId)).toEqual([]);
});

test("a member's admitted queued message names them, under the key its record carries", async () => {
  const store = teamStore();
  const mira = claimInstall(store, "Mira", DESKTOP);
  const oleh = redeemJoin(store, createInvite(store, mira.member, null).code, "Oleh", DESKTOP);
  const journal = makeJournal();
  const response = await post(add("oleh-queue-1", "after this turn, rerun the gate"), journal, oleh.cookie);
  expect(response.status).toBe(202);
  expect(store.latestConversationMember(conversationId)).toBe(oleh.member.id);
  const body = await response.json() as { receipt: { nativeQueue: { entryId: string; revision: number } } };
  const key = nativeQueueDeliveryKey(body.receipt.nativeQueue.entryId, body.receipt.nativeQueue.revision);
  expect(journal.nativeQueueRead(conversationId).map((entry) => entry.entryId)).toEqual([body.receipt.nativeQueue.entryId]);

  expect(messageSenders([key])[key]?.name).toBe("Oleh");
  expect(Object.keys(conversationMessageSenders(conversationId))).toEqual([key]);
  expect(sentEvents().map((event) => event.actor)).toEqual([{ kind: "member", memberId: oleh.member.id }]);

  /* A replay of the same request is the same admission: no second event. */
  const replay = await post(add("oleh-queue-1", "after this turn, rerun the gate"), journal, oleh.cookie);
  expect(replay.status).toBe(202);
  expect(sentEvents()).toHaveLength(1);
});

test("a refused queue admission leaves no author and no event", async () => {
  const store = teamStore();
  const mira = claimInstall(store, "Mira", DESKTOP);
  /* No hosted session: the journal refuses the native entry. */
  const response = await post(add("mira-queue-refused", "after this turn, rerun the gate"), makeJournal({ session: false }), mira.cookie);
  expect(response.status).toBe(409);
  expect(conversationMessageSenders(conversationId)).toEqual({});
  expect(sentEvents()).toEqual([]);
});

test("an agent queued version keeps its server author across admission", async () => {
  claimInstall(teamStore(), "Mira", DESKTOP);
  const journal = makeJournal();
  const response = await post({ ...add("agent-queue-1", "continue the review"), origin: { kind: "operator" } },
    journal, undefined, { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) });
  expect(response.status).toBe(202);
  expect(journal.nativeQueueRead(conversationId)[0]?.versions[0]?.origin).toMatchObject({
    /* This fixture's registry holds no such sender, so it counts as a teammate. */
    kind: "agent", role: "agent", conversationId: "conversation_agent", teammate: true,
  });
});

test.each([undefined, "same-origin", "none"])("a member's queue entry and edit keep the teammate mark whatever Fetch Metadata says (sec-fetch-site %s)", async (site) => {
  const store = teamStore();
  const owner = claimInstall(store, "Owner", DESKTOP);
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member", DESKTOP);
  setCallerConversationResolverForTests(() => null);
  const headers: Record<string, string> = site ? { "sec-fetch-site": site } : {};
  const sent: NativeQueueCommand[] = [];
  const journal = makeJournal();
  const execute = journal.executeOperation.bind(journal);
  journal.executeOperation = (command, options) => { sent.push(command as NativeQueueCommand); return execute(command, options); };
  for (const [id, cookie] of [["mate", member.cookie], ["mine", owner.cookie]] as const) {
    const response = await post(add(id, id), journal, cookie, headers);
    expect(response.status).toBe(202);
    const { receipt } = await response.json() as { receipt: { nativeQueue: { entryId: string; revision: number } } };
    await post({ ...add(`${id}-edit`, `${id} again`), action: "update", entryId: receipt.nativeQueue.entryId,
      expectedRevision: receipt.nativeQueue.revision }, journal, cookie, headers);
  }
  expect(sent.map(command => [command.action, "origin" in command ? command.origin : null])).toEqual([
    ["add", { kind: "operator", teammate: true }], ["update", { kind: "operator", teammate: true }],
    ["add", { kind: "operator" }], ["update", { kind: "operator" }],
  ]);
});

test("a failed native queue authority write refuses without a journal effect", async () => {
  const owner = claimInstall(teamStore(), "Owner", DESKTOP);
  const journal = makeJournal();
  const write = spyOn(TeamStore.prototype, "admitConversationMember").mockImplementation(() => { throw new Error("fixture write refused"); });
  try {
    const response = await post(add("authority-refusal", "Workspace request"), journal, owner.cookie);
    expect(response.status).toBe(503);
    expect(journal.nativeQueueRead(conversationId)).toEqual([]);
  } finally { write.mockRestore(); }
});
