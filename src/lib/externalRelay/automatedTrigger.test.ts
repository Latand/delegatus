import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";
import { AUTOMATED_TRIGGER_DETAIL, INVALID_REQUESTER_DETAIL, ownerRequesterTrigger, requestSchema, requesterTrigger, type ExternalRelayRequest } from "./protocol";
import { effectiveRequester, ownerTierFor } from "./profile";
import { answerPrompt, BOT_REPLY_LABELS } from "./prompt";
import { relayClock } from "./relayClock";
import { runClaimedRequest } from "./runner";
import { externalRelayFile, readRunLedger, updateRelayStore, type PairedRelay } from "./store";
import { readAnswerRecord } from "./answers";
import { readConversations } from "./conversations";
import { contextRequest, relayReply, sampleRequest } from "./request.fixture";
import { startTestRelay } from "./testRelay";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-automated-trigger-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
const home = path.join(root, "account");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, "auth.json"), "{}");
fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-sol" }] }));
const account: AccountContext = { engine: "codex", accountId: "answer", kind: "managed", home, transcriptRoot: home, env: { ...process.env } };
const original = accountManager.resolveHeadlessSpawn;
accountManager.resolveHeadlessSpawn = (() => ({ kind: "available", account })) as typeof original;
afterAll(() => {
  accountManager.resolveHeadlessSpawn = original;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(path.join(root, "state/external-relay/conversations.json"), { force: true });
  const requests = externalRelayFile("requests");
  fs.rmSync(requests, { force: true });
  fs.rmSync(`${requests}.lock`, { force: true });
});

const clock = relayClock(Date.parse("2026-09-28T12:00:05Z"), "UTC");
const owner = { key: "u1", name: "Owner", self: false } as const;
type Origin = "human" | "bot" | "business_bot" | undefined;
const authored = (origin: Origin) => origin === undefined ? { ...owner } : { ...owner, origin };

/** The owner's message m1 answers an earlier automated Business reply b1 sent
 * from the same account, after an ordinary bot posted k1. */
function ownerClaim(requestId: string, triggerOrigin: Origin, historyOrigins: boolean, requester: "owner" | "none" = "owner") {
  const [trigger] = contextRequest.input.conversation;
  const history = [
    { ...trigger, id: "k1", sent_at: "2026-09-28T11:58:00Z", text: "Weather bot: sunny",
      author: { key: "u9", name: "Weather", self: false, ...(historyOrigins ? { origin: "bot" as const } : {}) } },
    { ...trigger, id: "b1", sent_at: "2026-09-28T11:59:00Z", text: "Thanks, I will reply soon.",
      author: historyOrigins ? authored("business_bot") : authored(undefined) },
  ];
  return { ...contextRequest, request_id: requestId, answer: { ...contextRequest.answer, max_chars: 1000, progress: "none" as const },
    input: { ...contextRequest.input, tools: [],
      requester: requester === "owner" ? { ...contextRequest.input.requester, is_owner: true } : undefined,
      conversation: [...history, { ...trigger, text: "Please summarize the open issues", author: authored(triggerOrigin) }] } };
}

function pairedRelay(api_base: string): PairedRelay {
  return { id: "relay_automated", origin: api_base.replace(/\/v1$/, ""), api_base, name: "Test", description: "Test",
    credential: "x".repeat(43), owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    pairedAt: "2026-09-28T00:00:00.000Z", paused: false,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    targets: [{ id: "target_1", name: "Target", answered_by: "install", fallback: "service", enabled: true,
      engine: "codex", model: "gpt-6-sol", effort: "low", project: null, concurrency: 1, hardCapMinutes: 1, ownerTier: true }] };
}

for (const requester of ["owner", "none"] as const)
  test(`an automated Business reply from the owner's account starts no work (requester=${requester})`, async () => {
    const claim = ownerClaim(`rq_business_bot_${requester}`, "business_bot", true, requester);
    const parsed = requestSchema.safeParse(claim);
    expect(parsed.success).toBe(false);
    const messages = parsed.error!.issues.map(issue => issue.message);
    expect(messages).toContain(AUTOMATED_TRIGGER_DETAIL);
    expect(messages).not.toContain(INVALID_REQUESTER_DETAIL);
    const endpoints: string[] = [];
    const completions: unknown[] = [];
    const server = await startTestRelay((req, body) => {
      endpoints.push(req.url!.split("/").at(-1)!);
      if (req.url?.endsWith("/complete")) completions.push(body);
      return { body: { status: "accepted", duplicate: false } };
    });
    const selection = spyOn(accountManager, "resolveHeadlessSpawn");
    let launches = 0;
    try {
      const relay = pairedRelay(`${server.origin}/v1`);
      updateRelayStore(state => ({ ...state, relays: [relay] }));
      const result = await runClaimedRequest(relay, claim, undefined, { leaseWorker: false, command: "/missing-member-cli",
        ownerPorts: { launch: async () => { launches++; throw new Error("an automated trigger must not launch"); },
          observe: async () => ({ state: "ended", finalText: null }), stop: async () => {}, pollMs: 5 } });
      const declined = { lease_id: claim.lease_id, outcome: "declined", reason: "invalid_request", detail: AUTOMATED_TRIGGER_DETAIL, retry_after_s: null };
      expect(result).toMatchObject(declined);
      expect(endpoints).toEqual(["complete"]);
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject(declined);
      expect(launches).toBe(0);
      expect(selection).not.toHaveBeenCalled();
      expect(readRunLedger().runs.filter(run => run.requestId === claim.request_id)).toEqual([]);
      expect(readConversations()).toEqual([]);
      expect(readAnswerRecord(relay.id, claim.target_id, claim.request_id)).toMatchObject({ admitted: false, requester: null, input: null });
    } finally { selection.mockRestore(); await server.close(); }
  });

for (const variant of ["legacy payload without origin", "human trigger after automated replies"] as const)
  test(`an ordinary owner request is accepted: ${variant}`, async () => {
    const provenance = variant !== "legacy payload without origin";
    const claim = ownerClaim(`rq_owner_${provenance ? "human" : "legacy"}`, provenance ? "human" : undefined, provenance);
    const server = await startTestRelay(() => ({ body: { status: "accepted", duplicate: false } }));
    let prompt = "";
    try {
      const relay = pairedRelay(`${server.origin}/v1`);
      updateRelayStore(state => ({ ...state, relays: [relay] }));
      const result = await runClaimedRequest(relay, claim, undefined, { leaseWorker: false, ownerPorts: {
        launch: async input => {
          prompt = String(input.prompt);
          expect(readRunLedger().runs.find(run => run.requestId === claim.request_id)?.ownerTurn)
            .toMatchObject({ request: { text: "Please summarize the open issues" }, entry: { kind: "paired-owner", tier: "owner" } });
          return { status: 202, body: { conversationId: "conversation_owner_request", initialMessage: "delivered" } };
        },
        observe: async () => ({ state: "ended", finalText: relayReply("Done") }),
        stop: async () => {}, pollMs: 5,
      } });
      expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Done" } });
      const rows = JSON.parse(prompt.match(/<conversation>\n([^\n]+)\n<\/conversation>/)![1]!) as Record<string, unknown>[];
      const row = (id: string) => rows.find(item => item.id === id)!;
      expect(rows.map(item => item.id)).toEqual(["k1", "b1", "m1"]);
      for (const item of rows) expect(item.author).toEqual(item.id === "k1" ? { key: "u9", name: "Weather", self: false } : owner);
      expect(row("m1").bot_reply).toBeUndefined();
      expect(row("k1").bot_reply).toBe(provenance ? BOT_REPLY_LABELS.bot : undefined);
      expect(row("b1").bot_reply).toBe(provenance ? BOT_REPLY_LABELS.business_bot : undefined);
    } finally { await server.close(); }
  }, 10000);

test("owner authority recognition drops an automated trigger that reached it without wire validation", () => {
  const accepted = requestSchema.parse(ownerClaim("rq_recognition", "human", true));
  expect(ownerTierFor({ ownerTier: true }, accepted)).toEqual({ messageId: "m1", text: "Please summarize the open issues", requestText: null });
  expect(effectiveRequester(accepted)?.is_owner).toBe(true);
  const automated = structuredClone(accepted) as ExternalRelayRequest;
  automated.input.conversation.find(message => message.id === "m1")!.author.origin = "business_bot";
  expect(requesterTrigger(automated.input)).toBeNull();
  expect(ownerRequesterTrigger(automated.input)).toBeNull();
  expect(ownerTierFor({ ownerTier: true }, automated)).toBeNull();
  expect(effectiveRequester(automated)).toMatchObject({ key: "u1", is_owner: false, is_admin: false, is_anonymous_admin: false });
  // A second item under the trigger id that carries the automated origin is refused as well.
  const duplicate = structuredClone(accepted) as ExternalRelayRequest;
  duplicate.input.conversation.push({ ...duplicate.input.conversation.at(-1)!, author: { ...owner, origin: "business_bot" } });
  expect(ownerTierFor({ ownerTier: true }, duplicate)).toBeNull();
  expect(requestSchema.safeParse(duplicate).error?.issues.map(issue => issue.message)).toEqual([AUTOMATED_TRIGGER_DETAIL]);
});

test("an unknown origin value reads as a legacy payload and keeps today's owner rules", () => {
  const claim = ownerClaim("rq_unknown_origin", "human", false);
  const raw = structuredClone(claim) as unknown as { input: { conversation: { author: Record<string, unknown> }[] } };
  raw.input.conversation.at(-1)!.author.origin = "relay_future_kind";
  const parsed = requestSchema.parse(raw);
  expect(parsed.input.conversation.at(-1)!.author.origin).toBeUndefined();
  expect(ownerTierFor({ ownerTier: true }, parsed)).toEqual(ownerTierFor({ ownerTier: true }, requestSchema.parse(ownerClaim("rq_legacy", undefined, false))));
});

test("ordinary history labels automated messages and renders human and legacy rows unchanged", () => {
  const [base] = sampleRequest.input.conversation;
  const conversation = (origins: Origin[]) => origins.map((origin, index) => ({ ...base, id: `m${index + 1}`,
    sent_at: `2026-09-28T12:00:0${index}Z`, author: { key: `u${index + 1}`, name: `Author ${index + 1}`, self: false, ...(origin ? { origin } : {}) } }));
  const prompt = (origins: Origin[]) => answerPrompt(requestSchema.parse({ ...sampleRequest,
    input: { ...sampleRequest.input, conversation: conversation(origins), respond_to: `m${origins.length}` } }), "codex", {}, clock);
  const rows = (text: string) => JSON.parse(text.match(/<conversation>\n([^\n]+)\n<\/conversation>/)![1]!) as Record<string, unknown>[];
  const labelled = rows(prompt(["business_bot", "bot", "human"]));
  expect(labelled.map(row => row.bot_reply)).toEqual([BOT_REPLY_LABELS.business_bot, BOT_REPLY_LABELS.bot, undefined]);
  for (const [index, row] of labelled.entries())
    expect(row.author).toEqual({ key: `u${index + 1}`, name: `Author ${index + 1}`, self: false });
  expect(prompt(["human", "human", "human"])).toBe(prompt([undefined, undefined, undefined]));
});
