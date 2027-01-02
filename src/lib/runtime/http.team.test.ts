import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { NextRequest } from "next/server";

import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { setAgentRegistryForTests } from "@/lib/agent/registry";
import { teamGate } from "@/lib/team/gate";
import { grantQueueWorkspace } from "@/test-helpers/queueWorkspace";
import { GET as progress } from "@/app/api/runtime/delivery-progress/route";
import { messageSenders } from "@/lib/team";
import { claimInstall, createInvite, redeemJoin } from "@/lib/team/members";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { existingTeamStore, resetTeamStoreForTests, teamStore, teamStoreFile, TeamStore } from "@/lib/team/store";

import { migrationDeliveryFixture } from "@/test-helpers/migrationDelivery";
import { projectHostedRestart, runtimeJournalClient } from "./startupRecipient.fixture";
import { handleRuntimeDiscard, handleRuntimeCommand, type RuntimeHttpDependencies } from "./http";

/* The composer's send route and the team (sign-in-and-team §7.1): in team
   mode a person's message needs a member and is stamped with them against the
   key the feed joins its record to; without a team nothing changes. */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "http-team-"));
const previousStateDir = process.env.LLV_STATE_DIR;
const DESKTOP = { surface: "desktop" as const, browser: "chrome" as const };

function request(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://127.0.0.1/api/runtime/send", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

type HostAnswer = "admit" | "refuse";

/* `known` are the submission ids the delivery record already holds, as
   `deliveryAdmissionForKey` answers for them; everything else is fresh. */
function dependencies(enqueued: unknown[], host: HostAnswer = "admit", known: readonly string[] = []): RuntimeHttpDependencies {
  return {
    enabled: () => true,
    structuredEnabled: () => true,
    client: () => null,
    registry: () => ({
      deliveryAdmissionForKey: (_conversationId: string, key: string) => (known.includes(key)
        ? { outcome: "admitted", operationId: "op_earlier", deliveryId: "delivery_earlier", state: "delivered" }
        : { outcome: "not-executed" }),
    }) as never,
    recordOperatorRequest: () => null,
    enqueue: async (input) => {
      enqueued.push(input);
      return (host === "admit"
        ? { ok: true, structured: true, target: null, outcome: "held", operationId: `op_${enqueued.length}` }
        : { ok: false, structured: true, outcome: "failed", status: 409, error: "fixture host refused" }) as never;
    },
    recordOperatorAdmission: () => false,
  };
}

const sentEvents = () => existingTeamStore()!.events({ limit: 10, actions: ["message.sent"] });

beforeEach(() => {
  process.env.LLV_STATE_DIR = path.join(sandbox, `state-${Math.random().toString(36).slice(2)}`);
  resetTeamStoreForTests();
  setCallerConversationResolverForTests(() => "conversation_agent");
});

afterEach(() => {
  resetTeamStoreForTests();
  setCallerConversationResolverForTests(null);
});

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test("without a team a send goes through as it always did and no team file appears", async () => {
  const enqueued: unknown[] = [];
  await handleRuntimeCommand(request({ conversationId: "conversation_direct", text: "ship it", idempotencyKey: "solo-send-1" }), "send", dependencies(enqueued));
  expect(enqueued).toHaveLength(1);
  expect(fs.existsSync(teamStoreFile())).toBe(false);
});

test("in a team a send without a member session is refused before it is admitted", async () => {
  claimInstall(teamStore(), "Mira", DESKTOP);
  const enqueued: unknown[] = [];
  const response = await handleRuntimeCommand(request({ conversationId: "conversation_direct", text: "ship it", idempotencyKey: "anon-send-1" }), "send", dependencies(enqueued));
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "sign in required", code: "member_required" });
  expect(enqueued).toEqual([]);
});

test("two members' sends each carry their sender, and the audit says who sent what", async () => {
  const store = teamStore();
  const mira = claimInstall(store, "Mira", DESKTOP);
  const oleh = redeemJoin(store, createInvite(store, mira.member, null).code, "Oleh", DESKTOP);
  const enqueued: unknown[] = [];
  await handleRuntimeCommand(request({ conversationId: "conversation_direct", text: "review the seam", idempotencyKey: "mira-send-1" }, { cookie: `${MEMBER_COOKIE}=${mira.cookie}` }), "send", dependencies(enqueued));
  await handleRuntimeCommand(request({ conversationId: "conversation_direct", text: "check the host pin", idempotencyKey: "oleh-send-1" }, { cookie: `${MEMBER_COOKIE}=${oleh.cookie}` }), "send", dependencies(enqueued));
  expect(enqueued).toHaveLength(2);
  const senders = messageSenders(["mira-send-1", "oleh-send-1"]);
  expect(senders["mira-send-1"]?.name).toBe("Mira");
  expect(senders["oleh-send-1"]?.name).toBe("Oleh");
  const sent = existingTeamStore()!.events({ limit: 10, actions: ["message.sent"] });
  expect(sent.map((event) => event.actor)).toEqual([
    { kind: "member", memberId: oleh.member.id },
    { kind: "member", memberId: mira.member.id },
  ]);
  expect(sent.every((event) => event.subject?.id === "conversation_direct")).toBe(true);
  /* The audit never holds what was said. */
  const bytes = fs.readFileSync(teamStoreFile());
  expect(bytes.includes(Buffer.from("review the seam"))).toBe(false);
});

test("an agent's relay in a team is neither refused nor stamped with a person", async () => {
  claimInstall(teamStore(), "Mira", DESKTOP);
  const enqueued: unknown[] = [];
  await handleRuntimeCommand(request(
    { conversationId: "conversation_direct", text: "relay", idempotencyKey: "agent-send-1", origin: { kind: "operator" } },
    { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) },
  ), "send", dependencies(enqueued));
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toMatchObject({ origin: { kind: "agent", role: "agent", conversationId: "conversation_agent" } });
  expect(messageSenders(["agent-send-1"])).toEqual({});
});

test("direct runtime delivery keeps the server's agent author despite a claimed operator origin", async () => {
  const sent: unknown[] = [];
  const ports = { ...dependencies([]), enqueue: undefined,
    client: () => ({ command: async (command: unknown) => {
      sent.push(command);
      return { operationId: "op_agent_direct", receipt: { status: "delivered" } };
    } }) as never };
  const response = await handleRuntimeCommand(request(
    { conversationId: "conversation_direct", text: "relay", idempotencyKey: "agent-direct-1", origin: { kind: "operator" } },
    { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) },
  ), "send", ports);
  expect(response.status).toBe(200);
  expect(sent).toMatchObject([{ origin: { kind: "agent", role: "agent", conversationId: "conversation_agent" } }]);
});

test("a send the host refuses leaves no author and no event", async () => {
  const store = teamStore();
  const mira = claimInstall(store, "Mira", DESKTOP);
  const oleh = redeemJoin(store, createInvite(store, mira.member, null).code, "Oleh", DESKTOP);
  const response = await handleRuntimeCommand(
    request({ conversationId: "conversation_direct", text: "mine now", idempotencyKey: "delivered-earlier-by-someone-else" }, { cookie: `${MEMBER_COOKIE}=${oleh.cookie}` }),
    "send",
    dependencies([], "refuse"),
  );
  expect(response.status).toBe(409);
  expect(messageSenders(["delivered-earlier-by-someone-else"])).toEqual({});
  expect(sentEvents()).toEqual([]);
});

test("naming another message's submission id cannot make a member its sender", async () => {
  const store = teamStore();
  const mira = claimInstall(store, "Mira", DESKTOP);
  const oleh = redeemJoin(store, createInvite(store, mira.member, null).code, "Oleh", DESKTOP);
  /* A task send the delivery record holds, with no author: the host would
     answer the reuse as a replay of that delivery. */
  const replayed = await handleRuntimeCommand(
    request({ conversationId: "conversation_direct", text: "task text", idempotencyKey: "task-send-1" }, { cookie: `${MEMBER_COOKIE}=${oleh.cookie}` }),
    "send",
    dependencies([], "admit", ["task-send-1"]),
  );
  expect(replayed.status).toBe(202);
  expect(messageSenders(["task-send-1"])).toEqual({});
  expect(sentEvents()).toEqual([]);

  /* Mira's own message: its sender does not change when Oleh names it. */
  await handleRuntimeCommand(
    request({ conversationId: "conversation_direct", text: "review the seam", idempotencyKey: "mira-send-2" }, { cookie: `${MEMBER_COOKIE}=${mira.cookie}` }),
    "send",
    dependencies([]),
  );
  await handleRuntimeCommand(
    request({ conversationId: "conversation_direct", text: "review the seam", idempotencyKey: "mira-send-2" }, { cookie: `${MEMBER_COOKIE}=${oleh.cookie}` }),
    "send",
    dependencies([], "admit"),
  );
  expect(messageSenders(["mira-send-2"])["mira-send-2"]?.memberId).toBe(mira.member.id);
  expect(sentEvents().map((event) => event.actor)).toEqual([{ kind: "member", memberId: mira.member.id }]);
});

test("an author is read back only on the conversation the message was sent into", async () => {
  const store = teamStore();
  const mira = claimInstall(store, "Mira", DESKTOP);
  const oleh = redeemJoin(store, createInvite(store, mira.member, null).code, "Oleh", DESKTOP);
  /* Oleh sends into his own conversation under an id another conversation's
     message carries; that conversation's feed must not show him. */
  await handleRuntimeCommand(
    request({ conversationId: "conversation_oleh", text: "hello", idempotencyKey: "shared-id" }, { cookie: `${MEMBER_COOKIE}=${oleh.cookie}` }),
    "send",
    dependencies([]),
  );
  expect(messageSenders(["shared-id"], (id) => id === "conversation_oleh")["shared-id"]?.name).toBe("Oleh");
  expect(messageSenders(["shared-id"], (id) => id === "conversation_direct")).toEqual({});
  const enqueued: unknown[] = [];
  const ports = dependencies(enqueued);
  const enqueue = ports.enqueue!;
  ports.enqueue = async (...args) => {
    expect(store.latestConversationMember("conversation_direct")).toBe(oleh.member.id);
    return enqueue(...args);
  };
  await handleRuntimeCommand(request({ conversationId: "conversation_direct", text: "reuse in another conversation", idempotencyKey: "shared-id" },
    { cookie: `${MEMBER_COOKIE}=${oleh.cookie}` }), "send", ports);
  expect(enqueued).toHaveLength(1);
  resetTeamStoreForTests();
  expect(teamStore().latestConversationMember("conversation_direct")).toBe(oleh.member.id);
});

test("runtime question answers bind the member before sending the command", async () => {
  const store = teamStore();
  const owner = claimInstall(store, "Owner", DESKTOP);
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member", DESKTOP);
  let calls = 0;
  const response = await handleRuntimeCommand(request({ conversationId: "conversation_direct", idempotencyKey: "answer-authority",
    attentionId: "question-fixture", resolution: "accept" }, { cookie: `${MEMBER_COOKIE}=${member.cookie}` }), "answer", {
      ...dependencies([]), client: () => ({ command: async () => {
        calls++;
        expect(store.latestConversationMember("conversation_direct")).toBe(member.member.id);
        return { operationId: "answer-authority", receipt: { status: "delivered" } };
      } }) as never,
    });
  expect(response.status).toBe(200);
  expect(calls).toBe(1);
});

test.each((["send", "steer", "inject"] as const).flatMap(kind => [undefined, "same-origin", "none"].map(site => [kind, site] as const)))("a member's %s keeps the teammate mark whatever Fetch Metadata says (sec-fetch-site %s)", async (kind, site) => {
  const store = teamStore();
  const owner = claimInstall(store, "Owner", DESKTOP);
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member", DESKTOP);
  setCallerConversationResolverForTests(() => null);
  const enqueued: { origin?: unknown }[] = [];
  for (const [id, cookie] of [["mate", member.cookie], ["mine", owner.cookie]] as const) {
    await handleRuntimeCommand(request({ conversationId: "conversation_direct", text: id, idempotencyKey: id },
      { cookie: `${MEMBER_COOKIE}=${cookie}`, ...(site ? { "sec-fetch-site": site } : {}) }), kind, dependencies(enqueued));
  }
  expect(enqueued.map(entry => entry.origin)).toEqual([{ kind: "operator", teammate: true, teammateId: member.member.id }, { kind: "operator" }]);
});

test("a failed runtime authority write refuses before enqueue", async () => {
  const owner = claimInstall(teamStore(), "Owner", DESKTOP);
  const enqueued: unknown[] = [];
  const write = spyOn(TeamStore.prototype, "admitConversationMember").mockImplementation(() => { throw new Error("fixture write refused"); });
  try {
    const response = await handleRuntimeCommand(request({ conversationId: "conversation_direct", text: "request", idempotencyKey: "authority-refusal" },
      { cookie: `${MEMBER_COOKIE}=${owner.cookie}` }), "send", dependencies(enqueued));
    expect(response.status).toBe(503);
    expect(enqueued).toEqual([]);
    expect((await response.json()).delivery).toBe("refused");
  } finally { write.mockRestore(); }
});

test("ordinary discard uses the author of the reserved command, ignoring a forged origin", async () => {
  setCallerConversationResolverForTests(null);
  const store = teamStore();
  const owner = claimInstall(store, "Owner", DESKTOP);
  const author = redeemJoin(store, createInvite(store, owner.member, null).code, "Author", DESKTOP);
  const other = redeemJoin(store, createInvite(store, owner.member, null).code, "Peer", DESKTOP);
  const f = migrationDeliveryFixture("claude");
  try {
    projectHostedRestart(f.journal, "claude", f.conversation.id, f.key.sessionId, f.root, f.conversation.generations.at(-1)!.path, "running");
    const client = runtimeJournalClient(f.journal);
    setAgentRegistryForTests(f.registry);
    grantQueueWorkspace(f.root, owner.member.id, author.member.id);
    const at = "2026-01-02T00:00:00.000Z";
    store.putWorkspaceMember("w_queue", other.member.id, "member", owner.member.id, at);
    for (const [id, actor] of [["by-author", author], ["by-owner", owner]] as const) {
      const origin = { kind: "operator", teammate: true, teammateId: author.member.id } as const;
      f.registry.holdDelivery(f.conversation.id, id, id, "text", [], null, { operationId: id, origin });
      f.journal.executeOperation({ kind: "send", text: id, idempotencyKey: id, operationId: id,
        policy: "queue", conversationId: f.conversation.id, origin });
      const route = (cookie: string, operation: string = id, method = "DELETE") => new NextRequest(`http://127.0.0.1/api/runtime/operations/${operation}`, {
        method, headers: { host: "127.0.0.1", cookie: `${MEMBER_COOKIE}=${cookie}` },
        ...(method === "DELETE" ? { body: JSON.stringify({ origin, canRemove: true, conversationId: f.conversation.id }) } : {}),
      });
      const gate = (req: NextRequest) => teamGate(req, { bearerAuthenticated: false });
      const discard = async (cookie: string, operation: string = id) => {
        const req = route(cookie, operation);
        const response = gate(req) ?? await handleRuntimeDiscard(req, operation,
          { ...dependencies([]), client: () => client, registry: () => f.registry, kick: () => {} });
        return { status: response.status, body: await response.json() };
      };
      for (const method of ["GET", "POST", "HEAD"]) expect(gate(route(author.cookie, id, method))?.status).toBe(403);
      for (const who of [author, other, owner]) {
        const req = new NextRequest(`http://127.0.0.1/api/runtime/delivery-progress?operationId=${id}&progressOnly=1`,
          { headers: route(who.cookie).headers });
        const response = gate(req) ?? await progress(req);
        expect(await response.json()).toMatchObject({ removable: who === other ? [] : [id] });
      }
      const missing = await discard(other.cookie, "missing");
      expect(missing.status).toBe(404);
      expect(await discard(other.cookie)).toEqual(missing);
      setCallerConversationResolverForTests(() => "conversation_agent");
      const agentRequest = route(author.cookie);
      agentRequest.headers.set("x-llv-spawn-capability", "a".repeat(43));
      try {
        const denied = await handleRuntimeDiscard(agentRequest, id,
          { ...dependencies([]), client: () => client, registry: () => f.registry, kick: () => {} });
        expect({ status: denied.status, body: await denied.json() }).toEqual(missing);
      } finally { setCallerConversationResolverForTests(null); }
      if (actor === owner) {
        store.removeWorkspaceMember("w_queue", author.member.id);
        expect(await discard(author.cookie)).toEqual(missing);
      }
      expect(f.journal.operationResult(id)?.receipt.status).toBe("queued");
      expect((await discard(actor.cookie)).status).toBe(200);
      expect(f.journal.operationResult(id)?.receipt.reason).toBe("delivery-discarded");
    }
  } finally { setAgentRegistryForTests(null); await f.cleanup(); }
});
