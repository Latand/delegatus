import { createPageReader } from "./pageReader";
import { ownerRelayTargetMatches } from "./ownerAuthority";
import * as ownerContext from "./ownerBridgeContext";
import { setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import dns from "node:dns/promises";
import { callBody, toolSleep, type ToolLoopRuntime } from "./toolLoop";
import { requestSchema, handoffAnswerSchema, answerSchema, replyAnswerSchema, RELAY_MENTIONABLE, type ExternalRelayAnswer, type ExternalRelayCompletion, type ToolCallResult } from "./protocol";
import { ownerRequest, pendingRetryAfterSeconds, x1Request, x1Results, x1Errors, x1Dir } from "./toolLoop.fixture";
import { relayClaimCapabilities, sweepExternalRelayOrphans } from "./poller";
import { setRelaySwitch } from "./switches";
import { assertOwnerCaptureResponse } from "./ownerCapture.fixture";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import { procBackend } from "@/lib/proc";
import { processMatches, terminateHeadlessReviewerGroup } from "@/lib/agent/headless";
import type { AccountContext } from "@/lib/accounts/contracts";
import { createManagedClaudeAccount } from "@/lib/accounts/claude";
import { advertisedSlots, completeRelayRequest, HANDOFF_DETAIL, memberLimitDetail, runClaimedRequest as runClaimedRequestWithLeaseWorker, runningCount } from "./runner";
import { relayActivity, relayOutcomeLabel } from "./activity";
import { changeRun, dropRun, dropRunAsync, externalRelayFile, readRelayStore, readRunLedger, reserveRun, updateRelayStore, withFileLockAsync, type PairedRelay } from "./store";
import { confirmRelayPairing } from "./pairing";
import { relayReply, contextRequest, sampleRequest, serviceClaims } from "./request.fixture";
import { countMemberAnswers, listAnswerRecords, readAnswerRecord, settleInterruptedAnswer } from "./answers";
import { startTestRelay, deadlineNegotiatedCapture } from "./testRelay";
import { saveTasks, loadTasks } from "@/lib/tasks/store";
import { telegramRound, telegramTask } from "@/lib/prototypeReview/telegram.fixture";
import { prototypeCopyLine, prototypeReference } from "@/lib/prototypeReview/telegramAnswer";
import { prototypeDecisionText } from "@/lib/prototypeReview/decision";
import { RelayLeaseTransport } from "./relayLeaseTransport";
import { answerCapabilities, checkedAnswerV2 } from "./answerV2";
import { cloneReceipt } from "./clone.fixture";
import { richRequest } from "./rich.fixture";
import { relayClock, relayClockSection } from "./relayClock";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-runner-test-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(path.join(root, "state/external-relay/switches.json"), { force: true });
  fs.rmSync(path.join(root, "state/external-relay/conversations.json"), { force: true });
  const requests = externalRelayFile("requests");
  fs.rmSync(requests, { force: true });
  fs.rmSync(`${requests}.lock`, { force: true });
});
const original = accountManager.resolveHeadlessSpawn;
const home = path.join(root, "account");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, "auth.json"), "{}");
fs.writeFileSync(
  path.join(home, "models_cache.json"),
  JSON.stringify({ models: [{ slug: "gpt-6-sol" }] }),
);
const account: AccountContext = {
  engine: "codex",
  accountId: "answer",
  kind: "managed",
  home,
  transcriptRoot: home,
  env: { ...process.env },
};
accountManager.resolveHeadlessSpawn = (() => ({
  kind: "available",
  account,
})) as typeof original;
afterAll(() => {
  accountManager.resolveHeadlessSpawn = original;
});
/** The service's requester is the trigger's author: a substituted requester also writes the trigger. */
function askedBy<I extends { respond_to: string | null; conversation: readonly { id: string; author: { key: string } }[] }>(
  input: I, requester: Record<string, unknown> | null) {
  return { ...input, requester, conversation: !requester ? input.conversation : input.conversation.map(message =>
    message.id === input.respond_to ? { ...message, author: { ...message.author, key: String(requester.key) } } : message) };
}
function relay(api_base: string): PairedRelay {
  return {
    id: "relay_1",
    origin: api_base.replace(/\/v1$/, ""),
    api_base,
    name: "Test",
    description: "Test",
    credential: "x".repeat(43),
    owner: {
      namespace: "telegram",
      id: "101",
      display_name: "Owner",
      handle: null,
    },
    pairedAt: new Date().toISOString(),
    paused: false,
    limits: {
      max_response_bytes: 1048576,
      max_wait_s: 25,
      max_answer_chars: 4000,
    },
    targets: [
      {
        id: "target_1",
        name: "Target",
        answered_by: "install",
        fallback: "service",
        enabled: true,
        engine: "codex",
        model: "gpt-6-sol",
        effort: "low",
        project: null,
        concurrency: 1,
        hardCapMinutes: 1,
      },
    ],
  };
}

type RunnerRuntime = NonNullable<Parameters<typeof runClaimedRequestWithLeaseWorker>[3]>;
function runClaimedRequest(relayValue: PairedRelay, requestValue: unknown, onFreed?: () => void, runtime?: RunnerRuntime) {
  return runClaimedRequestWithLeaseWorker(relayValue, requestValue, onFreed, { ...runtime, leaseWorker: false });
}

test("capacity transition retains zero targets in the journal and ignores confirmed stop custody", () => {
  const paired = relay("http://127.0.0.1:1/v1"); paired.targets[0]!.concurrency = 3;
  const row = { requestId: "slot-old-a", leaseId: "fixture", relayId: paired.id, targetId: "target_1",
    childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: null, runDir: "", startedAt: "2026-01-01T00:00:00.000Z" };
  const lines: unknown[][] = [];
  const journal = spyOn(console, "info").mockImplementation((...args) => { lines.push(args); });
  try {
    reserveRun(row); reserveRun({ ...row, requestId: "slot-old-b" }); reserveRun({ ...row, requestId: "slot-current" });
    expect(advertisedSlots(paired)).toEqual([{ target_id: "target_1", free: 0 }]);
    expect(lines.some(line => line[0] === "External relay target capacity" && (line[1] as { free?: number }).free === 0)).toBe(true);
    dropRun("slot-current"); dropRun("slot-old-a"); dropRun("slot-old-b");
    for (const requestId of ["slot-old-a", "slot-old-b"]) reserveRun({ ...row, requestId,
      ownerTurn: { clientAttemptId: requestId, cancel: "interrupt", confirmed: true } });
    expect(advertisedSlots(paired)).toEqual([{ target_id: "target_1", free: 3 }]);
  } finally { journal.mockRestore(); for (const id of ["slot-old-a", "slot-old-b", "slot-current"]) dropRun(id); }
});

for (const downgrade of [false, true]) test(`production lease helper preserves a valid large Unicode completion${downgrade ? " through attachment downgrade" : ""}`, async () => {
  const request = richRequest(true);
  const text = "😀".repeat(20_000);
  const answer = checkedAnswerV2({ action: "reply", text, reply_to: "m1", format: "rich_markdown", buttons: [] }, request,
    answerCapabilities(request, "codex"), { handoff: true, ignore: true, stagedAttachments: 1 });
  expect(answer).not.toBeNull();
  expect(Buffer.byteLength(answer!.text)).toBe(80_000);
  const body = { lease_id: request.lease_id, outcome: "answered" as const, duration_ms: 0, answer: {
    action: "reply" as const, text, reply_to: "m1", format: "rich_markdown" as const, buttons: [],
    ...(downgrade ? { attachments: [{ attachment_id: "fixture_attachment", kind: "document" as const }] } : {}),
  } };
  const posts: typeof body[] = [];
  const server = await startTestRelay((req, value) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    if (req.url?.endsWith("/complete")) {
      posts.push(value as typeof body);
      if (downgrade && posts.length === 1) return { status: 422, body: { error: { code: "attachment_not_ready", message: "not ready" } } };
      return { body: { status: "accepted", duplicate: false } };
    }
    return { status: 404, body: {} };
  });
  const paired = relay(`${server.origin}/v1`);
  const transport = new RelayLeaseTransport(paired, request.request_id, request.target_id, request.lease_id, 10_000, () => {});
  try {
    await transport.ready;
    const result = await transport.complete(body, Date.now() + 10_000, 4000);
    expect(result.delivery).toBe("accepted");
    expect(result.body.outcome).toBe("answered");
    if (result.body.outcome !== "answered") throw new Error("accepted fixture returned no answer");
    expect(result.body.answer.text).toBe(text);
    expect(result.body.answer.attachments).toBeUndefined();
    expect(posts).toHaveLength(downgrade ? 2 : 1);
    expect(posts.at(-1)?.answer.text).toBe(text);
    expect(posts.at(-1)?.answer.attachments).toBeUndefined();
  } finally {
    await transport.close();
    await server.close();
  }
});

for (const refusalBeforeAck of [false, true]) test(`accepted completion releases capacity before chain cleanup and labels a racing heartbeat refusal (${refusalBeforeAck})`, async () => {
  const chains = await import("./conversations");
  let entered!: () => void, releaseCleanup!: () => void, releaseHeartbeat!: () => void, heartbeatArrived!: () => void, heartbeatLogged!: () => void;
  const cleanupEntered = new Promise<void>(r => { entered = r; });
  const cleanupGate = new Promise<void>(r => { releaseCleanup = r; });
  const heartbeatGate = new Promise<void>(r => { releaseHeartbeat = r; });
  const heartbeatPending = new Promise<void>(r => { heartbeatArrived = r; });
  const heartbeatJournal = new Promise<void>(r => { heartbeatLogged = r; });
  let completing = false;
  let completions = 0;
  const lines: unknown[][] = [];
  const info = console.info;
  const journal = spyOn(console, "info").mockImplementation((...args) => {
    lines.push(args); info(...args);
    if (args[0] === "External relay heartbeat" && (args[1] as { status?: number }).status === 409) heartbeatLogged();
  });
  const release = chains.releaseConversationAsync;
  const cleanup = spyOn(chains, "releaseConversationAsync").mockImplementation(async (id, patch, until) => {
    if (patch.state === "idle") { entered(); await cleanupGate; throw Error("fixture chain cleanup refused"); }
    return release(id, patch, until);
  });
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/heartbeat")) {
      if ((body as { seq: number }).seq > 1 && completing) {
        heartbeatArrived(); await heartbeatGate;
        return { status: 409, body: { error: { code: "lease_lost" } } };
      }
      return { body: { status: "ok" } };
    }
    if (req.url?.endsWith("/complete")) {
      completions++;
      completing = true;
      await heartbeatPending;
      if (refusalBeforeAck) { releaseHeartbeat(); await heartbeatJournal; }
      return { body: { status: "accepted", duplicate: false } };
    }
    return { status: 404 };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.concurrency = 3;
  for (const requestId of ["completion-stale-a", "completion-stale-b"]) reserveRun({ requestId, leaseId: "fixture", relayId: paired.id,
    targetId: "target_1", childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: null, runDir: "",
    startedAt: "2026-01-01T00:00:00.000Z", ownerTurn: { clientAttemptId: requestId, cancel: "interrupt", confirmed: true } });
  updateRelayStore(s => ({ ...s, relays: [paired] })); setRelaySwitch("chain_conversations", true);
  const request = { ...contextRequest, request_id: "slot-completion-race", chat: { key: "capacity-fixture" }, liveness: { ...contextRequest.liveness, heartbeat_interval_s: 2 },
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } };
  const pending = runClaimedRequestWithLeaseWorker(paired, request, undefined, { leaseWorker: true, ownerPorts: {
    launch: async () => ({ status: 202, body: { conversationId: "conversation_slot-completion" } }),
    observe: async () => ({ state: "ended", finalText: relayReply("Done") }), stop: async () => { throw Error("settled work must not be stopped"); },
  } }).then(value => ({ value }), error => ({ error }));
  try {
    await cleanupEntered;
    expect(advertisedSlots(paired)).toEqual([{ target_id: "target_1", free: 3 }]);
    expect(runningCount(paired.id, "target_1")).toBe(0);
    for (const id of ["completion-stale-a", "completion-stale-b"]) dropRun(id);
    await sweepExternalRelayOrphans();
    expect(readRunLedger().runs.some(row => row.requestId === request.request_id)).toBe(true);
    expect(chains.readConversations().some(row => row.state === "running")).toBe(true);
    releaseHeartbeat(); await heartbeatJournal;
    expect(lines.some(line => line[0] === "External relay heartbeat" && (line[1] as { phase?: string }).phase === "post_completion")).toBe(true);
    expect(readAnswerRecord(paired.id, "target_1", request.request_id)).toMatchObject({ outcome: "answered", delivery: "accepted" });
  } finally {
    releaseHeartbeat(); releaseCleanup(); await pending;
    cleanup.mockRestore(); journal.mockRestore();
    for (const id of ["completion-stale-a", "completion-stale-b"]) dropRun(id);
    // A failed cleanup leaves its durable marker. The same process's sweep
    // must release its chain without re-controlling the ended owner turn.
    await sweepExternalRelayOrphans({ launch: async () => { throw Error("unexpected launch"); },
      observe: async () => { throw Error("unexpected observation"); }, stop: async () => { throw Error("unexpected stop"); } });
    expect(chains.readConversations().every(row => row.state !== "running")).toBe(true);
    expect(completions).toBe(1);
    await server.close();
    for (const id of [request.request_id, "completion-stale-a", "completion-stale-b"]) dropRun(id);
  }
});
function stub(script: string) {
  const file = path.join(root, `stub-${crypto.randomUUID()}`);
  fs.writeFileSync(file, `#!/usr/bin/env bun\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"00000000-0000-0000-0000-000000000001"}));\nif(process.env.CODEX_HOME) await Bun.write(process.env.CODEX_HOME+"/sessions/rollout-fixture-00000000-0000-0000-0000-000000000001.jsonl", "fixture");\n${script}\n`);
  fs.chmodSync(file, 0o700);
  return file;
}
test.each(["enabled", "two-pairing-owners", "disabled", "long-reservation", "numbered-prose"])("prototype owner control records the web decision without capacity or an agent, and concurrent replay adds nothing (%s)", async kind => {
  const ownerTier = kind === "enabled" || kind === "two-pairing-owners";
  const round = telegramRound(); saveTasks([telegramTask([round])]);
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = ownerTier;
  const second = { ...paired, id: "other-pairing", owner: { ...paired.owner, id: "202" }, targets: [] };
  updateRelayStore(s => ({ ...s, relays: kind === "two-pairing-owners" ? [paired, second] : [paired] }));
  let selections = 0, launches = 0;
  const previous = accountManager.resolveHeadlessSpawn;
  accountManager.resolveHeadlessSpawn = (() => { selections++; return { kind: "exhausted", resetsAt: null }; }) as typeof previous;
  const copy = prototypeCopyLine(round);
  const prose = "Show 2  GIF previews.\nKeep  the captions.";
  const text = kind === "long-reservation" ? `${copy}, ${"я".repeat(20_000 - copy.length - 2)}`
    : kind === "numbered-prose" ? `${prototypeReference(round)} · ${prose}` : `${prototypeCopyLine(round, 2)}\nKeep these controls.`;
  const request = { ...contextRequest, request_id: `prototype-owner-${kind}`, answer: { ...contextRequest.answer, max_chars: 4000 }, input: {
    ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true },
    conversation: contextRequest.input.conversation.map(m => ({ ...m, text })) } };
  try {
    const ports = { command: "/missing-prototype-cli", ownerPorts: { launch: async () => { launches++; throw new Error("must not spawn"); },
      observe: async () => ({ state: "failed" as const }), stop: async () => {} } };
    const [result, duplicate] = await Promise.all([runClaimedRequest(paired, request, undefined, ports), runClaimedRequest(paired, request, undefined, ports)]);
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "m1" } });
    if (result?.outcome === "answered") expect(result.answer.text).toContain("✅ Записав рішення");
    if (duplicate !== null) expect(duplicate).toMatchObject({ outcome: "answered" });
    expect(selections).toBe(0); expect(launches).toBe(0); expect(completions).toHaveLength(1);
    const task = loadTasks()[0]!, decision = task.prototypeReviews![0]!.decision!;
    expect(decision).toMatchObject({ chosen: kind === "long-reservation" || kind === "numbered-prose" ? [] : [2], originalReply: text,
      answers: round.questions!.map(q => kind === "numbered-prose"
        ? { questionId: q.id, options: [], other: true } : { questionId: q.id, options: [0] }) });
    if (kind === "long-reservation") {
      expect(decision.recommendedWithReservation).toBe(true);
      expect(decision.comment).toBe(text.slice(copy.length));
      if (result?.outcome === "answered") expect(result.answer.text).toContain("рекомендовані з застереженням");
    } else expect(decision.comment).toBe(kind === "numbered-prose" ? prose : "Keep these controls.");
    expect(decision.delivery.clientMessageId).toBe(`prototype-decision:${round.id}`);
    if (kind === "long-reservation") {
      expect(Buffer.byteLength(decision.delivery.text)).toBeLessThanOrEqual(32_000);
      expect(decision.delivery.text).toContain("recommended with reservation");
      expect(decision.delivery.text).not.toContain("\uFFFD");
    } else expect(decision.delivery.text).toBe(prototypeDecisionText(task, round, decision));
    expect(readAnswerRecord(paired.id, "target_1", request.request_id)?.profile).toMatchObject({ owner: true, prototype: round.id });
    expect(readRunLedger().runs).toEqual([]);
    const persisted = JSON.stringify(loadTasks());
    const replay = await runClaimedRequest(paired, { ...request, lease_id: "repeat-".repeat(4) }, undefined, ports);
    expect(replay).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "m1" } });
    expect(JSON.stringify(loadTasks())).toBe(persisted);
    expect(selections).toBe(0); expect(launches).toBe(0);
  } finally { accountManager.resolveHeadlessSpawn = previous; await server.close(); }
});

test("the claimed relay records an Other token before a recommendation marker", async () => {
  const round = telegramRound(); saveTasks([telegramTask([round])]);
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const text = `${prototypeReference(round)} · Відповіді 1a 2a 3+ · Відповіді рекомендовані`;
  const request = { ...contextRequest, request_id: "prototype-other-before-recommendation", answer: { ...contextRequest.answer, max_chars: 4000 }, input: {
    ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true },
    conversation: contextRequest.input.conversation.map(m => ({ ...m, text })) } };
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-prototype-cli" });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "m1" } });
    if (result?.outcome === "answered") {
      expect(result.answer.text).toContain("рекомендовані з застереженням");
      expect(result.answer.text).toContain("3+");
    }
    expect(completions).toHaveLength(1);
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toMatchObject({
      originalReply: text,
      comment: "3+",
      recommendedWithReservation: true,
      answers: [
        { questionId: "place", options: [0] },
        { questionId: "scope", options: [0] },
        { questionId: "timing", options: [0], other: true },
      ],
    });
  } finally { await server.close(); }
});

for (const scenario of ["references", "lease-lost", "revoked", "revoked-with-two-owners", "disabled"] as const) test(`prototype ${scenario} refuses before recording or spawning`, async () => {
  const round = telegramRound(); saveTasks([telegramTask([round])]);
  const paired = relay("https://unused.invalid/v1"); paired.targets[0]!.ownerTier = scenario !== "disabled";
  const server = await startTestRelay((req) => {
    if (req.url?.endsWith("/heartbeat")) {
      if (scenario === "lease-lost") return { status: 409, body: { error: { code: "lease_lost", message: "gone" } } };
      if (scenario === "revoked" || scenario === "revoked-with-two-owners") updateRelayStore(s => ({ ...s,
        relays: s.relays.map(relay => relay.id === paired.id ? { ...relay, targets: [{ ...paired.targets[0]!, ownerTier: false }] } : relay) }));
      if (scenario === "disabled") updateRelayStore(s => ({ ...s, relays: [{ ...paired, targets: [{ ...paired.targets[0]!, enabled: false }] }] }));
    }
    return { body: { status: "ok" } };
  });
  paired.api_base = `${server.origin}/v1`; paired.origin = server.origin;
  const second = { ...paired, id: "other-pairing", owner: { ...paired.owner, id: "202" }, targets: [] };
  updateRelayStore(s => ({ ...s, relays: scenario === "revoked-with-two-owners" ? [paired, second] : [paired] }));
  const text = prototypeCopyLine(round, 2) + (scenario === "references" ? `\n${prototypeReference(round)}` : "");
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, request_id: `prototype-${scenario}`, answer: { ...contextRequest.answer, max_chars: 4000 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, conversation: contextRequest.input.conversation.map(m => ({ ...m, text })) } },
      undefined, { command: "/missing-prototype-cli" });
    if (scenario === "references") {
      expect(result).toMatchObject({ outcome: "answered" });
      if (result?.outcome === "answered") expect(result.answer.text).toContain("Не записав:");
    } else if (scenario === "lease-lost") expect(result).toBeNull();
    else expect(result).toMatchObject({ outcome: "failed" });
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
  } finally { await server.close(); }
});

for (const scenario of ["member", "owner-off-unknown", "unknown", "decided", "superseded"] as const) test(`prototype ${scenario} leaves decisions intact and only members use ordinary routing`, async () => {
  const round = telegramRound();
  const held = telegramTask([round]);
  if (scenario === "decided") round.decision = { chosen: [1], comment: "Earlier", at: round.createdAt,
    delivery: { state: "no-orchestrator", conversationId: null, clientMessageId: "decision", text: "decision" } };
  if (scenario === "superseded") held.prototypeReviews!.push(telegramRound("next"));
  saveTasks(scenario === "unknown" || scenario === "owner-off-unknown" ? [] : [held]);
  const before = JSON.stringify(loadTasks());
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = scenario !== "owner-off-unknown";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  let launches = 0;
  const text = prototypeCopyLine(round, 2);
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, request_id: `ordinary-${scenario}`, answer: { ...contextRequest.answer, max_chars: 4000 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: scenario !== "member" },
        tools: [], conversation: contextRequest.input.conversation.map(m => ({ ...m, text })) } }, undefined, {
      command: stub("const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Normal',reply_to:'m1'}));"),
      ownerPorts: { launch: async () => { launches++; return { status: 202, body: { conversationId: "conversation_ordinary" } }; },
        observe: async () => ({ state: "ended", finalText: relayReply("Normal") }), stop: async () => {}, pollMs: 5 },
    });
    const expected = scenario === "member" ? "Normal"
      : scenario === "decided" ? `Рішення для форми «${round.title}» уже записано`
      : scenario === "superseded" ? `Термін дії форми «${round.title}» минув` : "Ця форма недоступна";
    expect(result).toMatchObject({ outcome: "answered", answer: { text: expect.stringContaining(expected) } });
    expect(launches).toBe(0);
    expect(JSON.stringify(loadTasks())).toBe(before);
  } finally { await server.close(); }
});

test("an unsafe provider home declines as a profile error before launch", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const previous = accountManager.resolveHeadlessSpawn;
  const previousClaudeHome = process.env.LLV_CLAUDE_HOME;
  try {
    process.env.LLV_CLAUDE_HOME = path.join(root, "empty-claude-home");
    fs.mkdirSync(process.env.LLV_CLAUDE_HOME, { recursive: true });
    const provider = createManagedClaudeAccount("Relay provider", {
      config: { baseUrl: "https://provider.invalid", model: "provider-model", smallFastModel: null },
      token: "local-provider-fixture-token",
    });
    fs.rmSync(path.join(provider.home, ".provider-token"));
    const unsafeAccount: AccountContext = {
      ...account,
      engine: "claude",
      home: provider.home,
    };
    accountManager.resolveHeadlessSpawn = (() => ({
      kind: "available", account: unsafeAccount,
    })) as typeof previous;
    const paired = relay(`${server.origin}/v1`);
    paired.targets[0] = { ...paired.targets[0]!, engine: "claude", model: "haiku" };
    const outcome = await runClaimedRequest(paired, {
      ...sampleRequest, request_id: "rq_unsafe_provider_home",
    }, undefined, { command: stub("throw new Error('should not launch')") });
    expect(outcome).toMatchObject({ outcome: "declined", reason: "profile_error" });
    expect(readAnswerRecord(paired.id, "target_1", "rq_unsafe_provider_home")?.admitted).toBe(false);
    expect(completions).toHaveLength(1);
    expect(readRunLedger().runs).toEqual([]);
    expect(runningCount(paired.id, "target_1")).toBe(0);
  } finally {
    accountManager.resolveHeadlessSpawn = previous;
    if (previousClaudeHome === undefined) delete process.env.LLV_CLAUDE_HOME;
    else process.env.LLV_CLAUDE_HOME = previousClaudeHome;
    await server.close();
  }
});
test("heartbeat 1 acknowledges the claim before account selection and a held owner spawn", async () => {
  const beats: { seq: number; progress: unknown }[] = [];
  let release!: () => void;
  const slowSpawn = new Promise<void>(resolve => { release = resolve; });
  let selectedAfterAck = false, launchedAfterAck = false, spawnStarted = false;
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) { beats.push(body as typeof beats[number]); return { body: { status: "ok" } }; }
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.features = ["progress_steps"];
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockImplementation(() => {
    selectedAfterAck = beats.length > 0;
    return { kind: "available", account };
  });
  const claimedAt = Date.now();
  const pending = runClaimedRequest(paired, { ...contextRequest, request_id: "early-ack",
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
    ownerPorts: { launch: async () => { spawnStarted = true; launchedAfterAck = beats.length > 0; await slowSpawn;
      return { status: 202, body: { conversationId: "conversation_early_ack" } }; },
      observe: async () => ({ state: "ended", finalText: relayReply("Done") }), stop: async () => {}, pollMs: 1 },
  });
  try {
    for (let i = 0; i < 100 && !spawnStarted; i++) await Bun.sleep(5);
    expect(beats[0]).toMatchObject({ seq: 1, progress: { kind: "step", label: "accepted" } });
    expect(Date.now() - claimedAt).toBeLessThan(contextRequest.liveness.ack_window_s * 1000);
    expect(selectedAfterAck).toBe(true);
    expect(launchedAfterAck).toBe(true);
    expect(readRunLedger().runs.some(run => run.requestId === "early-ack")).toBe(true);
  } finally {
    release(); await pending; selection.mockRestore(); await server.close();
  }
});

test("a slow first acknowledgement cannot start work after the request cutoff", async () => {
  let launches = 0;
  const completions: unknown[] = [];
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/heartbeat")) { await Bun.sleep(350); return { body: { status: "ok" } }; }
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  const pending = runClaimedRequest(paired, {
    ...contextRequest, request_id: "slow-first-ack-cutoff",
    deadline_at: new Date(Date.now() + 150).toISOString(),
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } },
  }, undefined, { ownerPorts: {
    launch: async () => { launches++; return { status: 202, body: { conversationId: "conversation_too_late" } }; },
    observe: async () => ({ state: "ended", finalText: "Too late" }), stop: async () => {}, pollMs: 1,
  } });
  try {
    expect(await pending).toMatchObject({ outcome: "declined", reason: "busy" });
    expect(launches).toBe(0);
    expect(completions).toHaveLength(1);
  } finally { await server.close(); }
});

test("a completion ready after the absolute deadline receives no renewed retry window", async () => {
  let completions = 0, settled = false;
  const server = await startTestRelay(async req => {
    if (req.url?.endsWith("/heartbeat")) { await Bun.sleep(350); return { body: { status: "ok" } }; }
    if (req.url?.endsWith("/complete")) { completions++; return { status: 503, body: { error: { code: "unavailable" } } }; }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`);
  const previous = accountManager.resolveHeadlessSpawn;
  accountManager.resolveHeadlessSpawn = (() => ({ kind: "exhausted", resetsAt: null })) as typeof previous;
  const pending = runClaimedRequest(paired, {
    ...sampleRequest, request_id: "completion-after-deadline",
    deadline_at: new Date(Date.now() + 150).toISOString(),
  }).finally(() => { settled = true; });
  try {
    await Promise.race([pending, Bun.sleep(1300)]);
    expect(settled).toBe(true);
    expect(completions).toBe(1);
  } finally { accountManager.resolveHeadlessSpawn = previous; await server.close(); }
}, 5000);

test("an accepted busy decline remains terminal after its execution slot row is gone", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body as typeof completions[number]);
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`);
  const blocker = { requestId: "terminal-claim-blocker", leaseId: "blocker-lease", relayId: paired.id, targetId: "target_1",
    childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid),
    runDir: root, startedAt: new Date().toISOString() };
  expect(reserveRun(blocker, 1)).toBe("added");
  const request = { ...sampleRequest, request_id: "terminal-busy-request", deadline_at: new Date(Date.now() + 10_100).toISOString() };
  try {
    expect(await runClaimedRequest(paired, request)).toMatchObject({ outcome: "declined", reason: "busy" });
    expect(readRunLedger().runs.map(run => run.requestId)).toEqual([blocker.requestId]);
    dropRun(blocker.requestId);
    expect(await runClaimedRequest(paired, request)).toMatchObject({ outcome: "declined", reason: "busy" });
    expect(completions).toEqual([{ lease_id: request.lease_id, outcome: "declined", reason: "busy", detail: null, retry_after_s: null }]);
  } finally { dropRun(blocker.requestId); await server.close(); }
});

test("failed feature refresh during an early completion releases duplicate suppression", async () => {
  let refuse = true;
  const server = await startTestRelay(() => refuse ? { status: 400, body: { error: { code: "unknown_feature" } } } : { body: { status: "ok" } });
  const paired = relay(`${server.origin}/v1`);
  const request = { ...sampleRequest, request_id: "early-refresh-failure", target_id: "unconfigured" };
  try {
    await expect(runClaimedRequest(paired, request, undefined, { onUnknownFeature: async () => { throw new Error("refresh failed"); } })).rejects.toThrow("refresh failed");
    refuse = false;
    expect(await runClaimedRequest(paired, request)).toMatchObject({ outcome: "declined", reason: "not_configured" });
  } finally { refuse = false; await server.close(); }
});

test("invalid compact completion retries end at the captured request deadline", async () => {
  setRelaySwitch("chain_conversations", true);
  setRelaySwitch("compact", true);
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let attempts = 0, accept = false, settled = false;
  const server = await startTestRelay(() => {
    attempts++; now += 601000;
    return accept ? { body: { status: "ok" } } : { status: 503, body: { error: { code: "unavailable" } } };
  });
  const pending = runClaimedRequest(relay(`${server.origin}/v1`), { kind: "compact", request_id: "invalid-compact-deadline", lease_id: sampleRequest.lease_id })
    .then(value => { settled = true; return value; });
  try {
    await Promise.race([pending, Bun.sleep(300)]);
    expect(settled).toBe(true);
    expect(attempts).toBe(1);
    expect(await pending).toMatchObject({ outcome: "declined", reason: "invalid_request" });
  } finally { accept = true; await pending; clock.mockRestore(); setRelaySwitch("compact", false); setRelaySwitch("chain_conversations", false); await server.close(); }
}, 10000);

test("an early decline keeps heartbeats during delivery without renewing its deadline", async () => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let heartbeatCount = 0, completionCount = 0, acceptCompletion = false, settled = false;
  const heartbeatWaiters: (() => void)[] = [];
  const server = await startTestRelay(async req => {
    if (req.url?.endsWith("/heartbeat")) {
      heartbeatCount++;
      heartbeatWaiters.splice(0).forEach(resolve => resolve());
      return { body: { status: "ok" } };
    }
    if (req.url?.endsWith("/complete")) {
      completionCount++;
      if (acceptCompletion) return { body: { status: "accepted", duplicate: false } };
      now += 46_000;
      await Promise.race([
        new Promise<void>(resolve => heartbeatWaiters.push(resolve)),
        Bun.sleep(1200),
      ]);
      return { status: 503, body: { error: { code: "unavailable" } } };
    }
    return { status: 404 };
  });
  const paired = relay(`${server.origin}/v1`);
  const previousSelection = accountManager.resolveHeadlessSpawn;
  accountManager.resolveHeadlessSpawn = (() => ({ kind: "exhausted", resetsAt: null })) as typeof previousSelection;
  const request = { ...sampleRequest, request_id: "early_decline_completion_retry",
    deadline_at: new Date(now + 120_000).toISOString(),
    liveness: { ...sampleRequest.liveness, heartbeat_interval_s: 2, stall_window_s: 120 } };
  const pending = runClaimedRequest(paired, request).then(outcome => { settled = true; return outcome; });
  try {
    const firstResult = await Promise.race([
      pending.then(outcome => ({ kind: "settled" as const, outcome })),
      Bun.sleep(7000).then(() => ({ kind: "timeout" as const })),
    ]);
    expect(firstResult.kind).toBe("settled");
    if (firstResult.kind === "settled") {
      expect(firstResult.outcome).toMatchObject({ outcome: "declined", reason: "no_capacity" });
    }
    expect(completionCount).toBeGreaterThan(0);
    expect(heartbeatCount).toBeGreaterThan(1);
    expect(readAnswerRecord(paired.id, "target_1", request.request_id)?.delivery).toBe("unconfirmed");
    expect(readRunLedger().runs.some(run => run.requestId === request.request_id)).toBe(false);
    expect(advertisedSlots(paired)).toEqual([{ target_id: "target_1", free: 1 }]);
  } finally {
    acceptCompletion = true;
    heartbeatWaiters.splice(0).forEach(resolve => resolve());
    if (!settled) await Promise.race([pending, Bun.sleep(7000)]);
    accountManager.resolveHeadlessSpawn = previousSelection;
    clock.mockRestore();
    await server.close();
  }
}, 12000);

test("heartbeat journal records safe paths, attempts and refusal reasons without identifiers or content", async () => {
  const logs: unknown[][] = [];
  const logger = spyOn(console, "info").mockImplementation((...args) => { logs.push(args); });
  const server = await startTestRelay(req => req.url?.endsWith("/heartbeat")
    ? { status: 409, body: { error: { code: "lease_lost", message: "private remote detail" } } }
    : { body: { status: "accepted", duplicate: false } });
  const paired = relay(`${server.origin}/v1`); paired.features = ["progress_steps"];
  const request = { ...sampleRequest, request_id: "journal-request" };
  try {
    expect(await runClaimedRequest(paired, request, undefined, { command: "/missing-journal-cli" })).toBeNull();
    const journal = logs.filter(row => row[0] === "External relay heartbeat");
    expect(journal).toHaveLength(2);
    expect(journal[0]![1]).toMatchObject({ path: "/requests/:request/heartbeat", seq: 1, phase: "attempt" });
    expect(journal[1]![1]).toMatchObject({ path: "/requests/:request/heartbeat", seq: 1, phase: "failed", status: 409, code: "lease_lost" });
    for (const secret of [paired.credential, request.lease_id, request.request_id, "journal-", "private remote detail", request.input.request_text])
      if (secret) expect(JSON.stringify(journal)).not.toContain(secret);
  } finally { logger.mockRestore(); await server.close(); }
});

test("heartbeat sends stay on their grid despite acknowledgement latency", async () => {
  const sends: number[] = [];
  const server = await startTestRelay(async req => {
    if (req.url?.endsWith("/heartbeat")) { sends.push(Date.now()); await Bun.sleep(800); }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, request_id: "cadence",
      liveness: { ...contextRequest.liveness, heartbeat_interval_s: 2 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      ownerPorts: { launch: async () => ({ status: 202, body: { conversationId: "conversation_cadence" } }),
        observe: async () => sends.length >= 6 ? { state: "ended", finalText: relayReply("Done") } : { state: "running" }, stop: async () => {}, pollMs: 20 },
    });
    expect(result?.outcome).toBe("answered");
    expect(sends.length).toBeGreaterThanOrEqual(6);
    // Keep enough scheduler tolerance while still distinguishing the 2s
    // cadence from serial sends that would add the 800ms acknowledgement.
    for (let i = 1; i < sends.length; i++) expect(sends[i]! - sends[i - 1]!).toBeLessThanOrEqual(2500);
  } finally { await server.close(); }
}, 25000);

test("heartbeats continue through silence, newest progress is sent, completion frees slot", async () => {
  const beats: { seq: number; progress: { label: string } | null }[] = [];
  const completed: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) {
      beats.push(body as typeof beats[number]);
      return { body: { status: "ok" } };
    }
    if (req.url?.endsWith("/complete")) {
      completed.push(body);
      return { body: { status: "accepted", duplicate: false } };
    }
    return { status: 404 };
  });
  const script = stub(
    `const a=process.argv.slice(2);await Bun.stdin.text();console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'First'}}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Checking notes'}}));await Bun.sleep(2300);await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:'m1'}));`,
  );
  try {
    const paired = relay(`${server.origin}/v1`);
    const request = {
      ...sampleRequest,
      liveness: { ...sampleRequest.liveness, heartbeat_interval_s: 2 },
    };
    expect(advertisedSlots(paired)).toEqual([
      { target_id: "target_1", free: 1 },
    ]);
    const pending = runClaimedRequest(paired, request, undefined, {
      command: script,
    });
    await Bun.sleep(300);
    expect(advertisedSlots(paired)).toEqual([
      { target_id: "target_1", free: 0 },
    ]);
    const outcome = await pending;
    expect(outcome?.outcome).toBe("answered");
    expect(beats.length).toBeGreaterThanOrEqual(2);
    expect(beats[0].seq).toBe(1);
    expect(beats[1]!.progress!.label).toBe("Checking notes");
    /* The settings page reads the same label, kept in memory for the relay. */
    expect(relayActivity(paired.id).lastProgress).toMatchObject({ targetId: "target_1", label: "Checking notes" });
    expect(completed).toHaveLength(1);
    expect(runningCount(paired.id, "target_1")).toBe(0);
    expect(readRunLedger().runs).toEqual([]);
  } finally {
    await server.close();
  }
});

test.each(["repeated", "only"] as const)("the requested progress line never reaches the answer text (%s)", async kind => {
  const completed: { outcome?: string; reason?: string; answer?: { text?: string } }[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) {
      completed.push(body as typeof completed[number]);
      return { body: { status: "accepted", duplicate: false } };
    }
    return { body: { status: "ok" } };
  });
  const note = "Writing a short reply.";
  const text = kind === "repeated" ? `${note}\n\nHi there` : note;
  const script = stub(`const a=process.argv.slice(2);await Bun.stdin.text();console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(note)}}}));await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:${JSON.stringify(text)},reply_to:'m1'}));`);
  try {
    const paired = relay(`${server.origin}/v1`);
    const outcome = await runClaimedRequest(paired, { ...sampleRequest, request_id: `progress-note-${kind}` }, undefined, { command: script });
    if (kind === "repeated") expect(outcome).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Hi there", reply_to: "m1" } });
    else expect(outcome).toMatchObject({ outcome: "failed", reason: "invalid_answer" });
    expect(completed).toHaveLength(1);
    expect(JSON.stringify(completed[0])).not.toContain(note);
    expect(readRunLedger().runs).toEqual([]);
  } finally {
    await server.close();
  }
});

test("a queued step crossing a grid point sends the overdue regular heartbeat immediately", async () => {
  const sends: { at: number; seq: number; label?: string }[] = [];
  let queuedAckAt = 0;
  let overdueSent = false;
  const cadenceAfterAck: number[] = [];
  const schedule = globalThis.setTimeout;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
    if (queuedAckAt && !overdueSent && new Error().stack?.includes("armCadence")) cadenceAfterAck.push(Number(args[1] ?? 0));
    return schedule(...args);
  }) as typeof setTimeout);
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/heartbeat")) {
      const beat = body as { seq: number; progress?: { label?: string } };
      if (queuedAckAt) overdueSent = true;
      sends.push({ at: Date.now(), seq: beat.seq, label: beat.progress?.label });
      if (beat.progress?.label === "queued") { await Bun.sleep(1500); queuedAckAt = Date.now(); }
      return { body: { status: "ok" } };
    }
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true; paired.features = ["progress_steps"];
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  try {
    const result = await runClaimedRequest(paired, {
      ...contextRequest, request_id: "queued-step-grid-boundary",
      liveness: { ...contextRequest.liveness, heartbeat_interval_s: 2 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } },
    }, undefined, { ownerPorts: {
      launch: async () => ({ status: 202, body: { conversationId: "conversation_grid", initialMessage: "queued" } }),
      observe: async () => {
        const queued = sends.find(beat => beat.label === "queued");
        return queued && sends.some(beat => beat.seq > queued.seq) ? { state: "ended", finalText: relayReply("Done") } : { state: "running", firstMessagePending: true };
      }, stop: async () => {}, pollMs: 5,
    } });
    expect(result?.outcome).toBe("answered");
    const queued = sends.find(beat => beat.label === "queued")!;
    const following = sends.find(beat => beat.seq > queued.seq)!;
    expect(following.seq).toBeGreaterThan(queued.seq);
    expect(cadenceAfterAck.every(delay => delay === 0)).toBe(true);
    expect(following.at - queued.at).toBeLessThan(1900);
  } finally { timers.mockRestore(); await server.close(); }
}, 10000);
test("a full target waits for its slot and a nonzero CLI exit cannot use a written answer", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) =>
    req.url?.endsWith("/complete")
      ? (completions.push(body),
        { body: { status: "accepted", duplicate: false } })
      : { body: { status: "ok" } },
  );
  const script = stub(
    `const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));await Bun.sleep(700);process.exit(2);`,
  );
  try {
    const paired = relay(`${server.origin}/v1`);
    const first = runClaimedRequest(
      paired,
      { ...sampleRequest, request_id: "rq_2" },
      undefined,
      { command: script },
    );
    await Bun.sleep(150);
    const busy = await runClaimedRequest(
      paired,
      { ...sampleRequest, request_id: "rq_3" },
      undefined,
      { command: script },
    );
    expect(busy).toMatchObject({ outcome: "failed", reason: "agent_error" });
    expect(await first).toMatchObject({
      outcome: "failed",
      reason: "agent_error",
    });
    expect(completions).toHaveLength(2);
    expect(runningCount(paired.id, "target_1")).toBe(0);
  } finally {
    await server.close();
  }
});
test("a lost lease cancels the child and never completes", async () => {
  let completes = 0;
  const server = await startTestRelay((req) =>
    req.url?.endsWith("/heartbeat")
      ? {
          status: 409,
          body: { error: { code: "lease_lost", message: "gone" } },
        }
      : (completes++, { body: { status: "accepted", duplicate: false } }),
  );
  const script = stub(`await Bun.stdin.text();await Bun.sleep(5000);`);
  try {
    const outcome = await runClaimedRequest(
      relay(`${server.origin}/v1`),
      { ...sampleRequest, request_id: "rq_4" },
      undefined,
      { command: script },
    );
    expect(outcome).toBeNull();
    expect(completes).toBe(0);
  } finally {
    await server.close();
  }
});
test("unacknowledged heartbeats stop the child after the stall window", async () => {
  let completes = 0;
  let beats = 0;
  const server = await startTestRelay((req) => {
    if (req.url?.endsWith("/heartbeat")) {
      beats++;
      return { status: 503, body: { error: { code: "unavailable", message: "later" } } };
    }
    completes++;
    return { body: { status: "accepted", duplicate: false } };
  });
  const script = stub(`await Bun.stdin.text();await Bun.sleep(30000);`);
  try {
    const paired = relay(`${server.origin}/v1`);
    const start = Date.now();
    const outcome = await runClaimedRequest(paired, {
      ...sampleRequest, request_id: "rq_stalled",
      liveness: { ...sampleRequest.liveness, heartbeat_interval_s: 2, stall_window_s: 10 },
    }, undefined, { command: script, timeoutMs: 15000 });
    expect(outcome).toBeNull();
    expect(Date.now() - start).toBeLessThan(14000);
    expect(beats).toBeGreaterThanOrEqual(2);
    expect(completes).toBe(0);
    expect(readRunLedger().runs).toEqual([]);
    expect(runningCount(paired.id, "target_1")).toBe(0);
  } finally {
    await server.close();
  }
}, 20_000);
test("a ledger failure after launch stops the child before failed completion", async () => {
  let childPid: number | null = null;
  let childIdentity: string | null = null;
  let aliveAtCompletion = true;
  let groupAliveAtCompletion = true;
  let slotsAtCompletion = -1;
  let injected = false;
  const server = await startTestRelay((req) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    aliveAtCompletion = processMatches(childPid, childIdentity);
    try {
      process.kill(-childPid!, 0);
    } catch {
      groupAliveAtCompletion = false;
    }
    slotsAtCompletion = advertisedSlots(paired)[0]?.free ?? -1;
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`);
  const script = stub(`await Bun.stdin.text();await Bun.sleep(30000);`);
  try {
    const outcome = await runClaimedRequest(paired, {
      ...sampleRequest, request_id: "rq_ledger_failure",
    }, undefined, {
      command: script,
      processIdentity: (pid) => {
        const identity = procBackend.processIdentity(pid);
        if (!injected) {
          injected = true;
          childPid = pid;
          childIdentity = identity;
          const file = externalRelayFile("runs");
          const original = fs.readFileSync(file, "utf8");
          fs.writeFileSync(file, "{broken");
          setTimeout(() => fs.writeFileSync(file, original), 0);
        }
        return identity;
      },
    });
    expect(injected).toBe(true);
    expect(outcome).toMatchObject({ outcome: "failed", reason: "agent_error" });
    expect(aliveAtCompletion).toBe(false);
    expect(groupAliveAtCompletion).toBe(false);
    expect(slotsAtCompletion).toBe(0);
    expect(readRunLedger().runs).toEqual([]);
    expect(runningCount(paired.id, "target_1")).toBe(0);
  } finally {
    if (processMatches(childPid, childIdentity))
      terminateHeadlessReviewerGroup(childPid!, childIdentity);
    await server.close();
  }
}, 10_000);
test("a persistent ledger read error still releases the local slot", async () => {
  const requestId = "rq_ledger_unreadable";
  const ledgerFile = externalRelayFile("runs");
  let originalLedger: string | null = null;
  let childPid: number | null = null;
  let childIdentity: string | null = null;
  let completions = 0;
  const pairedServer = await startTestRelay((req) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    completions++;
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${pairedServer.origin}/v1`);
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args) => { errors.push(args.join(" ")); };
  try {
    const outcome = await runClaimedRequest(paired, {
      ...sampleRequest, request_id: requestId,
    }, undefined, {
      command: stub(`await Bun.stdin.text();await Bun.sleep(30000);`),
      processIdentity: (pid) => {
        const identity = procBackend.processIdentity(pid);
        if (originalLedger === null) {
          childPid = pid;
          childIdentity = identity;
          originalLedger = fs.readFileSync(ledgerFile, "utf8");
          fs.writeFileSync(ledgerFile, "{broken");
        }
        return identity;
      },
    });
    expect(outcome).toMatchObject({ outcome: "failed", reason: "agent_error" });
    expect(completions).toBe(1);
    expect(runningCount(paired.id, "target_1")).toBe(0);
    expect(errors.some((message) => message.startsWith("External relay run ledger cleanup failed"))).toBe(true);
  } finally {
    console.error = originalError;
    if (originalLedger !== null) {
      fs.writeFileSync(ledgerFile, originalLedger);
      dropRun(requestId);
    }
    if (processMatches(childPid, childIdentity))
      terminateHeadlessReviewerGroup(childPid!, childIdentity);
    await pairedServer.close();
  }
}, 10_000);
test("an acknowledged heartbeat still keeps the run alive after a delayed response", async () => {
  const completions: unknown[] = [];
  const started = Date.now();
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/heartbeat")) {
      if (Date.now() - started < 8000)
        return { status: 503, body: { error: { code: "unavailable", message: "later" } } };
      await Bun.sleep(3000);
      return { body: { status: "ok" } };
    }
    completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const script = stub(
    `const a=process.argv.slice(2);await Bun.stdin.text();await Bun.sleep(12000);await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`,
  );
  try {
    const outcome = await runClaimedRequestWithLeaseWorker(relay(`${server.origin}/v1`), {
      ...sampleRequest, request_id: "rq_late_ack",
      liveness: { ...sampleRequest.liveness, heartbeat_interval_s: 2, stall_window_s: 10 },
    }, undefined, { command: script, timeoutMs: 18000, leaseWorker: true });
    expect(outcome?.outcome).toBe("answered");
    expect(completions).toHaveLength(1);
  } finally {
    await server.close();
  }
}, 20_000);
test("Claude startup failure without init completes agent_error", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const script = stub(`await Bun.stdin.text();process.exit(2);`);
  try {
    const paired = relay(`${server.origin}/v1`);
    paired.targets[0].engine = "claude";
    const outcome = await runClaimedRequest(paired, {
      ...sampleRequest, request_id: "rq_claude_startup",
    }, undefined, { command: script });
    expect(outcome).toMatchObject({ outcome: "failed", reason: "agent_error" });
    expect(completions).toHaveLength(1);
  } finally {
    await server.close();
  }
});
test("completion retry reuses the identical body after a lost response", async () => {
  const bodies: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    bodies.push(body);
    return bodies.length === 1
      ? { drop: true }
      : { body: { status: "accepted", duplicate: true } };
  });
  const script = stub(
    `const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`,
  );
  try {
    const outcome = await runClaimedRequest(
      relay(`${server.origin}/v1`),
      { ...sampleRequest, request_id: "rq_5" },
      undefined,
      { command: script },
    );
    expect(outcome?.outcome).toBe("answered");
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual(bodies[1]);
  } finally {
    await server.close();
  }
});
test("accepted completion stays terminal if local settlement contends", async () => {
  const completions: unknown[] = [];
  const requestId = "rq_settlement_contention";
  const requestLock = `${externalRelayFile("requests")}.lock`;
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) {
      completions.push(body);
      fs.writeFileSync(requestLock, JSON.stringify({ pid: process.pid, identity: procBackend.processIdentity(process.pid) }), { flag: "wx" });
      setTimeout(() => fs.rmSync(requestLock, { force: true }), 6200);
    }
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`);
  try {
    const result = await runClaimedRequest(paired, { ...sampleRequest, request_id: requestId,
      deadline_at: new Date(Date.now() + 30000).toISOString() }, undefined,
      { command: stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`) });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done" } });
    expect(completions).toHaveLength(1);
    dropRun(requestId);
    expect(await runClaimedRequest(paired, { ...sampleRequest, request_id: requestId,
      deadline_at: new Date(Date.now() + 30000).toISOString() })).toMatchObject({ outcome: "answered", answer: { text: "Done" } });
    expect(completions).toHaveLength(1);
  } finally {
    fs.rmSync(requestLock, { force: true });
    await server.close();
  }
}, 15000);

test("claim identity contention waits within the request budget", async () => {
  const heartbeats: unknown[] = [];
  const completions: unknown[] = [];
  const requestLock = `${externalRelayFile("requests")}.lock`;
  fs.mkdirSync(path.dirname(requestLock), { recursive: true });
  fs.writeFileSync(requestLock, JSON.stringify({ pid: process.pid, identity: procBackend.processIdentity(process.pid) }), { flag: "wx" });
  const release = setTimeout(() => fs.rmSync(requestLock, { force: true }), 6200);
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) heartbeats.push(body);
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  try {
    const started = Date.now();
    const result = await runClaimedRequest(relay(`${server.origin}/v1`), { ...sampleRequest,
      request_id: "rq_claim_contention", deadline_at: new Date(started + 30000).toISOString() }, undefined,
      { command: stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`) });
    expect(result?.outcome).toBe("answered");
    expect(Date.now() - started).toBeGreaterThanOrEqual(6000);
    expect(heartbeats.length).toBeGreaterThan(0);
    expect(completions).toHaveLength(1);
  } finally {
    clearTimeout(release);
    fs.rmSync(requestLock, { force: true });
    await server.close();
  }
}, 15000);

test("an immediately available last-ten-seconds request may answer", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  try {
    const deadlineAt = Date.now() + 5000;
    const result = await runClaimedRequest(relay(`${server.origin}/v1`), { ...sampleRequest,
      request_id: "rq_last_ten_seconds", deadline_at: new Date(deadlineAt).toISOString() }, undefined,
      { command: stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`) });
    expect(result?.outcome).toBe("answered");
    expect(Date.now()).toBeLessThan(deadlineAt);
    expect(completions).toHaveLength(1);
  } finally { await server.close(); }
}, 10000);

test("an immediately admitted owner can answer in the final ten seconds", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  try {
    const deadlineAt = Date.now() + 5000;
    const result = await runClaimedRequest(paired, { ...contextRequest, request_id: "rq_owner_final_ten_seconds",
      deadline_at: new Date(deadlineAt).toISOString(), answer: { ...contextRequest.answer, max_chars: 1000, progress: "none" },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, { ownerPorts: {
        launch: async () => ({ status: 202, body: { conversationId: "conversation_deadline", initialMessage: "delivered" } }),
        observe: async () => ({ state: "ended", finalText: relayReply("Done") }),
        stop: async () => {}, pollMs: 5,
      } });
    expect(result?.outcome).toBe("answered");
    expect(Date.now()).toBeLessThan(deadlineAt);
    expect(completions).toHaveLength(1);
  } finally { await server.close(); }
}, 10000);

test("a confirmed owner run outlives the service deadline and delivers its answer late", async () => {
  const completions: unknown[] = [];
  const stops: string[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/send")) completions.push(body);
    return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: 12 }, request_id: "rq_confirmed_past_deadline",
      deadline_at: new Date(Date.now() + 700).toISOString(),
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      ownerPorts: {
        launch: async () => ({ status: 202, body: { conversationId: "conversation_past_deadline", initialMessage: "delivered" } }),
        observe: async () => { await Bun.sleep(1100); return { state: "ended", finalText: relayReply("Done") }; },
        stop: async (_id, action) => { stops.push(action); }, pollMs: 5,
      },
    });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Done" } });
    expect(stops).toEqual([]);
    expect(completions).toHaveLength(1);
  } finally { await server.close(); }
}, 10000);

test("claim contention through expiry never sends a completion without exclusive request custody", async () => {
  const completions: unknown[] = [];
  const requestLock = `${externalRelayFile("requests")}.lock`;
  fs.mkdirSync(path.dirname(requestLock), { recursive: true });
  fs.writeFileSync(requestLock, JSON.stringify({ pid: process.pid, identity: procBackend.processIdentity(process.pid) }), { flag: "wx" });
  const release = setTimeout(() => fs.rmSync(requestLock, { force: true }), 5000);
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  try {
    const request = { ...sampleRequest, request_id: "rq_claim_contention_expired",
      deadline_at: new Date(Date.now() + 3000).toISOString() };
    const results = await Promise.all([
      runClaimedRequest(relay(`${server.origin}/v1`), request),
      runClaimedRequest(relay(`${server.origin}/v1`), request),
    ]);
    expect(results).toEqual([null, null]);
    expect(completions).toHaveLength(0);
  } finally {
    clearTimeout(release);
    fs.rmSync(requestLock, { force: true });
    await server.close();
  }
}, 10000);
test("unknown request kind is declined as unsupported", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((_req, body) => {
    completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  try {
    const outcome = await runClaimedRequest(
      relay(`${server.origin}/v1`),
      { ...sampleRequest, kind: "summarize", request_id: "rq_kind" },
    );
    expect(outcome).toMatchObject({ outcome: "declined", reason: "unsupported_kind" });
    expect(completions).toHaveLength(1);
  } finally {
    await server.close();
  }
});
test("404 heartbeat drops the lease and cancels the child", async () => {
  let completes = 0;
  const server = await startTestRelay((req) =>
    req.url?.endsWith("/heartbeat")
      ? { status: 404, body: { error: { code: "not_found", message: "gone" } } }
      : (completes++, { body: { status: "accepted", duplicate: false } }),
  );
  const script = stub(`await Bun.stdin.text();await Bun.sleep(5000);`);
  try {
    const outcome = await runClaimedRequest(
      relay(`${server.origin}/v1`),
      { ...sampleRequest, request_id: "rq_404" },
      undefined,
      { command: script },
    );
    expect(outcome).toBeNull();
    expect(completes).toBe(0);
  } finally {
    await server.close();
  }
});
test("a duplicate claim leaves the held lease alone", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) =>
    req.url?.endsWith("/heartbeat")
      ? { body: { status: "ok" } }
      : (completions.push(body), { body: { status: "accepted", duplicate: false } }),
  );
  const script = stub(
    `const a=process.argv.slice(2);await Bun.stdin.text();await Bun.sleep(500);await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`,
  );
  const paired = relay(`${server.origin}/v1`);
  const request = { ...sampleRequest, request_id: "rq_duplicate" };
  const first = runClaimedRequest(paired, request, undefined, { command: script });
  try {
    // The ledger becomes visible before reserveRunAsync returns and marks the
    // request active. Wait for the original module before checking its copy.
    for (let i = 0; i < 30 && runningCount(paired.id, "target_1") === 0; i++) await Bun.sleep(20);
    expect(readRunLedger().runs.map((run) => run.requestId)).toContain(request.request_id);
    const routeCopy = await import("./runner.ts" + "?route-copy") as typeof import("./runner");
    expect(routeCopy.runningCount(paired.id, "target_1")).toBe(1);
    expect(await runClaimedRequest({ ...paired, paused: true }, request, undefined, { command: script })).toBeNull();
    expect(readRunLedger().runs.map((run) => run.requestId)).toContain(request.request_id);
    expect((await first)?.outcome).toBe("answered");
    expect(completions).toHaveLength(1);
  } finally {
    try { await first; } finally { await server.close(); }
  }
});
test("newly confirmed targets default to a 30 minute hard cap and have no grants", async () => {
  const owner = {
    namespace: "test", id: "owner", display_name: "Owner", handle: null,
  };
  const target = {
    target_id: "target", name: "Target", answered_by: "install" as const,
    fallback: "service" as const,
  };
  const server = await startTestRelay(() => ({
    body: { credential: "x".repeat(43), version: 1, owner, targets: [target] },
  }));
  try {
    updateRelayStore((store) => ({
      ...store,
      pending: [{
        id: "pending_cap", origin: server.origin, api_base: `${server.origin}/v1`,
        name: "Test", description: "", limits: relay(`${server.origin}/v1`).limits,
        pairing_id: "pair_cap", poll_secret: "x".repeat(43),
        code: "1234-5678", verify_url: null,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        poll_interval_s: 2, owner, targets: [target],
      }],
    }));
    const confirmed = await confirmRelayPairing("pending_cap", owner.id);
    expect(confirmed.targets[0].hardCapMinutes).toBe(30);
    const stored = readRelayStore().relays.find(relay => relay.id === confirmed.id)!.targets[0];
    expect(stored).not.toHaveProperty("requesters");
    expect(stored).not.toHaveProperty("ownerTier");
  } finally {
    await server.close();
  }
});
test("exhausted account sends a retry hint in seconds", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  accountManager.resolveHeadlessSpawn = (() => ({
    kind: "exhausted", resetsAt: Math.floor(Date.now() / 1000) + 3600,
  })) as typeof original;
  try {
    const outcome = await runClaimedRequest(relay(`${server.origin}/v1`), {
      ...sampleRequest, request_id: "rq_exhausted",
    });
    expect(outcome).toMatchObject({ outcome: "declined", reason: "no_capacity" });
    expect(outcome?.outcome === "declined" && outcome.retry_after_s).toBeGreaterThanOrEqual(3598);
    expect(outcome?.outcome === "declined" && outcome.retry_after_s).toBeLessThanOrEqual(3600);
    expect(completions).toHaveLength(1);
  } finally {
    accountManager.resolveHeadlessSpawn = (() => ({ kind: "available", account })) as typeof original;
    await server.close();
  }
});
test("a note arriving during a heartbeat is sent on the next beat", async () => {
  const beats: { seq: number; progress: { label: string } | null }[] = [];
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/heartbeat")) {
      beats.push(body as typeof beats[number]);
      if (beats.length === 1) await Bun.sleep(450);
    }
    return { body: { status: "ok" } };
  });
  const script = stub(`await Bun.stdin.text();await Bun.sleep(100);console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Still working'}}));await Bun.sleep(3000);const a=process.argv.slice(2);await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`);
  try {
    const outcome = await runClaimedRequest(relay(`${server.origin}/v1`), {
      ...sampleRequest, request_id: "rq_progress_race",
      liveness: { ...sampleRequest.liveness, heartbeat_interval_s: 2 },
    }, undefined, { command: script });
    expect(outcome?.outcome).toBe("answered");
    expect(beats[0].progress).toBeNull();
    expect(beats.some((beat) => beat.progress?.label === "Still working")).toBe(true);
  } finally {
    await server.close();
  }
});
test("local answers and early declines survive recovery while completion is pending", async () => {
  for (const earlyDecline of [false, true]) {
    let received!: () => void;
    let release!: () => void;
    const seen = new Promise<void>((resolve) => { received = resolve; });
    const acknowledgement = new Promise<void>((resolve) => { release = resolve; });
    const server = await startTestRelay(async (req) => {
      if (req.url?.endsWith("/complete")) {
        received();
        await acknowledgement;
        return { body: { status: "accepted", duplicate: false } };
      }
      return { body: { status: "ok" } };
    });
    const paired = relay(`${server.origin}/v1`);
    paired.paused = earlyDecline;
    const requestId = earlyDecline ? "rq_pending_decline" : "rq_pending_answer";
    const pending = runClaimedRequest(paired, { ...sampleRequest, request_id: requestId }, undefined, {
      command: stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`),
    });
    try {
      await seen;
      const record = readAnswerRecord(paired.id, "target_1", requestId);
      expect(record).toMatchObject({
        state: "finished", delivery: "unconfirmed", input: sampleRequest.input,
        outcome: earlyDecline ? "declined:disabled" : "answered",
        answer: earlyDecline ? null : { action: "reply", text: "Done", reply_to: null },
      });
      // The recovery path only settles unfinished model work; a persisted
      // local result keeps its answer and its uncertain original receipt.
      settleInterruptedAnswer(paired.id, "target_1", requestId, "refused");
      expect(readAnswerRecord(paired.id, "target_1", requestId)).toEqual(record);
      release();
      await pending;
      expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({
        delivery: "accepted", answer: record?.answer, outcome: record?.outcome,
      });
    } finally {
      release();
      await pending;
      await server.close();
    }
  }
}, 15_000);

test("413 on a short rich answer delivers the full plain text and retains the original", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    completions.push(body);
    return completions.length === 1
      ? { status: 413, body: { error: { code: "too_large", message: "large" } } }
      : { body: { status: "accepted", duplicate: false } };
  });
  const script = stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done.',reply_to:null,format:'rich_markdown',buttons:[{label:'Open',url:'https://example.test'}]}));`);
  try {
    const outcome = await runClaimedRequest(relay(`${server.origin}/v1`), {
      ...sampleRequest, request_id: "rq_too_large",
    }, undefined, { command: script });
    expect(completions.map((body) => { const completion = body as { outcome: string; reason?: string }; return [completion.outcome, completion.reason]; })).toEqual([
      ["answered", undefined], ["answered", undefined],
    ]);
    expect(outcome).toMatchObject({ outcome: "answered", answer: { text: "Done.", format: "plain", buttons: [] } });
    expect(outcome).not.toHaveProperty("tooLong");
    expect(completions[1]).toMatchObject({ outcome: "answered", answer: { text: "Done.", format: "plain" } });
    expect(readAnswerRecord("relay_1", "target_1", "rq_too_large")).toMatchObject({
      outcome: "answered", delivery: "accepted",
      completionRefusals: [{ status: 413, code: "too_large", reason: "too_large" }],
      answer: { action: "reply", text: "Done.", reply_to: null },
    });
  } finally {
    await server.close();
  }
});
for (const engine of ["codex", "claude"] as const)
  test(`${engine} forbidden tool cancels the child and completes profile_violation`, async () => {
    const completions: unknown[] = [];
    const server = await startTestRelay((req, body) => {
      if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
      completions.push(body);
      return { body: { status: "accepted", duplicate: false } };
    });
    const script = stub(engine === "codex"
      ? `await Bun.stdin.text();console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command:'false'}}));await Bun.sleep(5000);`
      : `await Bun.stdin.text();console.log(JSON.stringify({type:'system',subtype:'init',tools:['StructuredOutput','Bash'],mcp_servers:[]}));await Bun.sleep(5000);`);
    const journal = spyOn(console, "info").mockImplementation(() => {});
    const start = Date.now();
    try {
      const paired = relay(`${server.origin}/v1`);
      paired.targets[0].engine = engine;
      const outcome = await runClaimedRequest(paired, {
        ...sampleRequest, request_id: `rq_violation_${engine}`,
      }, undefined, { command: script });
      expect(outcome).toMatchObject({ outcome: "failed", reason: "profile_violation" });
      const finished = journal.mock.calls.find(([label]) => label === "External relay request finished");
      expect(JSON.parse(String(finished?.[1]))).toMatchObject({
        profileViolation: engine === "codex" ? "unexpected Codex item" : "unexpected Claude tools",
      });
      expect(completions).toHaveLength(1);
      expect(Date.now() - start).toBeLessThan(4000);
      expect(readRunLedger().runs).toEqual([]);
      expect(runningCount(paired.id, "target_1")).toBe(0);
    } finally {
      journal.mockRestore();
      await server.close();
    }
  });
test("hard cap kills the child and completes failed hard_cap", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) return { body: { status: "ok" } };
    completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const script = stub(`await Bun.stdin.text();await Bun.sleep(5000);`);
  try {
    const paired = relay(`${server.origin}/v1`);
    const outcome = await runClaimedRequest(paired, {
      ...sampleRequest, request_id: "rq_hard_cap",
    }, undefined, { command: script, timeoutMs: 300 });
    expect(outcome).toMatchObject({ outcome: "failed", reason: "hard_cap" });
    expect(completions).toHaveLength(1);
    expect(readRunLedger().runs).toEqual([]);
    expect(runningCount(paired.id, "target_1")).toBe(0);
  } finally {
    await server.close();
  }
});


test("a drain holds a claimed answer without a child while its slot stays advertised, then admits after release", async () => {
  const { drainFile, writeDrain, releaseDrain } = await import("@/lib/selfUpdate/drain");
  const marker = path.join(root, "drain-child-marker");
  const command = stub(`const a=process.argv; await Bun.stdin.text(); await Bun.write(${JSON.stringify(marker)}, "launched"); await Bun.write(a[a.indexOf('--output-last-message')+1], JSON.stringify({action:'reply', text:'Done', reply_to:'m1'}));`);
  const completed: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completed.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${server.origin}/v1`);
  const request = { ...sampleRequest, request_id: "rq_drain" };
  try {
    writeDrain(drainFile(), { id: "relay-hold", target: "a".repeat(40), since: new Date().toISOString(), until: 0, persistent: true });
    const pending = runClaimedRequest(paired, request, undefined, { command });
    await Bun.sleep(100);
    expect(fs.existsSync(marker)).toBe(false); expect(readRunLedger().runs).toEqual([]);
    expect(advertisedSlots(paired)).toEqual([{ target_id: "target_1", free: 1 }]);
    releaseDrain(drainFile(), "relay-hold");
    expect(advertisedSlots(paired)).toEqual([{ target_id: "target_1", free: 1 }]);
    expect(await pending).toMatchObject({ outcome: "answered" });
    expect(fs.readFileSync(marker, "utf8")).toBe("launched");
    expect(completed).toHaveLength(1);
  } finally { releaseDrain(drainFile(), "relay-hold"); await server.close(); }
});

test("an answer admitted before drain completes normally while fresh children stay held", async () => {
  const { drainFile, writeDrain, releaseDrain } = await import("@/lib/selfUpdate/drain");
  const marker = path.join(root, "admitted-child-marker");
  const gate = path.join(root, "admitted-child-release");
  const command = stub(`const a=process.argv; await Bun.stdin.text(); await Bun.write(${JSON.stringify(marker)}, "launched"); while(!require('node:fs').existsSync(${JSON.stringify(gate)})) await Bun.sleep(10); await Bun.write(a[a.indexOf('--output-last-message')+1], JSON.stringify({action:'reply', text:'Done', reply_to:'m1'}));`);
  const server = await startTestRelay(() => ({ body: { status: "accepted", duplicate: false } }));
  const paired = relay(`${server.origin}/v1`);
  const pending = runClaimedRequest(paired, { ...sampleRequest, request_id: "rq_admitted_drain" }, undefined, { command });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await Bun.sleep(10);
    expect(fs.existsSync(marker)).toBe(true);
    writeDrain(drainFile(), { id: "relay-admitted", target: "a".repeat(40), since: new Date().toISOString(), until: 0, persistent: true });
    fs.writeFileSync(gate, "release");
    expect(await pending).toMatchObject({ outcome: "answered" });
    expect(readRunLedger().runs).toEqual([]);
  } finally { fs.writeFileSync(gate, "release"); await pending; releaseDrain(drainFile(), "relay-admitted"); await server.close(); }
});

/** A Codex stub that answers with the hand-off action when its schema offers it, and records the schema and prompt it saw. */
function handoffStub(seen: string) {
  return stub(
    `const a=process.argv.slice(2);const prompt=await Bun.stdin.text();const schema=await Bun.file(a[a.indexOf('--output-schema')+1]).text();await Bun.write(${JSON.stringify(seen)},JSON.stringify({schema,prompt}));await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:schema.includes('handoff')?'handoff':'reply',text:'I will mute them',reply_to:'m1'}));`,
  );
}
test("a hand-off completes as declined/handoff with no text, and its exchange is recorded", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } };
  });
  const seen = path.join(root, "handoff-seen.json");
  try {
    const paired = relay(`${server.origin}/v1`);
    const outcome = await runClaimedRequest(paired, { ...contextRequest, request_id: "rq_handoff" }, undefined, { command: handoffStub(seen) });
    const sent = { lease_id: sampleRequest.lease_id, outcome: "declined", reason: "handoff", detail: HANDOFF_DETAIL, retry_after_s: null };
    expect(outcome).toEqual(sent as typeof outcome);
    expect(completions).toEqual([sent]);
    const { schema } = JSON.parse(fs.readFileSync(seen, "utf8"));
    expect(JSON.parse(schema).properties.action.enum).toEqual(["reply", "ignore", "handoff", "call"]);
    const record = readAnswerRecord(paired.id, "target_1", "rq_handoff");
    expect(record).toMatchObject({
      state: "finished",
      outcome: "declined:handoff",
      answer: { action: "handoff", text: "", reply_to: null },
      delivery: "accepted",
      engine: "codex",
      model: "gpt-6-sol",
      targetName: "Target",
    });
    // The input is kept as received, unknown fields included.
    expect(record?.input).toEqual(contextRequest.input);
    expect(record?.durationMs).toBeGreaterThanOrEqual(0);
    // Neither the lease nor the credential is written into the record.
    const files = fs.readdirSync(path.join(process.env.LLV_STATE_DIR!, "external-relay/answers", paired.id, "target_1"));
    const text = files.map((name) => fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "external-relay/answers", paired.id, "target_1", name), "utf8")).join("");
    expect(text).not.toContain(sampleRequest.lease_id);
    expect(text).not.toContain(paired.credential);
  } finally {
    await server.close();
  }
});
test("without a service tool index the reader loop still accepts a plain reply", async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } };
  });
  const seen = path.join(root, "legacy-seen.json");
  try {
    const paired = relay(`${server.origin}/v1`);
    const outcome = await runClaimedRequest(paired, { ...sampleRequest, request_id: "rq_legacy_schema", answer: { max_chars: 100, progress: "none" } }, undefined, { command: handoffStub(seen) });
    expect(outcome).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "I will mute them", reply_to: "m1" } });
    expect(JSON.parse(JSON.parse(fs.readFileSync(seen, "utf8")).schema).properties.action.enum).toEqual(["reply", "ignore", "call"]);
    expect(readAnswerRecord(paired.id, "target_1", "rq_legacy_schema")).toMatchObject({
      outcome: "answered", answer: { action: "reply", text: "I will mute them" }, delivery: "accepted",
    });
  } finally {
    await server.close();
  }
});
test("declines, lost leases and refused completions are recorded too", async () => {
  let completeStatus = 200;
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat"))
      return req.url.includes("rq_rec_lost") && (body as { seq: number }).seq > 1
        ? { status: 409, body: { error: { code: "lease_lost", message: "gone" } } }
        : { body: { status: "ok" } };
    return completeStatus === 200
      ? { body: { status: "accepted", duplicate: false } }
      : { status: completeStatus, body: { error: { code: "lease_lost", message: "gone" } } };
  });
  try {
    const paired = relay(`${server.origin}/v1`);
    paired.paused = true;
    expect(await runClaimedRequest(paired, { ...sampleRequest, request_id: "rq_rec_paused" })).toMatchObject({ reason: "disabled" });
    expect(readAnswerRecord(paired.id, "target_1", "rq_rec_paused")).toMatchObject({ state: "finished", outcome: "declined:disabled", answer: null, delivery: "accepted", engine: null });
    paired.paused = false;
    expect(await runClaimedRequest(paired, { ...sampleRequest, request_id: "rq_rec_lost", liveness: { ...sampleRequest.liveness, heartbeat_interval_s: 2 } }, undefined, { command: stub(`await Bun.stdin.text();await Bun.sleep(5000);`) })).toBeNull();
    expect(readAnswerRecord(paired.id, "target_1", "rq_rec_lost")).toMatchObject({ state: "finished", outcome: "lease_lost", delivery: null, engine: "codex" });
    completeStatus = 409;
    expect(await runClaimedRequest(paired, { ...sampleRequest, request_id: "rq_rec_refused", kind: "other" })).toMatchObject({ reason: "unsupported_kind" });
    expect(readAnswerRecord(paired.id, "target_1", "rq_rec_refused")).toMatchObject({ outcome: "declined:unsupported_kind", delivery: "refused" });
    // A request whose ids cannot name a file is answered and not recorded.
    expect(await runClaimedRequest(paired, { ...sampleRequest, request_id: "../escape", target_id: "../x" })).toMatchObject({ reason: "invalid_request" });
    expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "external-relay/answers", paired.id, "..", "x"))).toBe(false);
    const listed = listAnswerRecords(paired.id, "target_1").map((row) => row.requestId);
    expect(listed.slice(0, 3)).toEqual(["rq_rec_refused", "rq_rec_lost", "rq_rec_paused"]);
  } finally {
    await server.close();
  }
}, 15_000);

test("every relay answer uses cached native search, and the record says so", async () => {
  const server = await startTestRelay((req) => ({ body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } }));
  const argsFile = path.join(root, "web-search-args.json");
  const script = stub(
    `const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(${JSON.stringify(argsFile)},JSON.stringify(a));await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`,
  );
  try {
    const paired = relay(`${server.origin}/v1`);
    expect(await runClaimedRequest(paired, { ...sampleRequest, request_id: "rq_web_search" }, undefined, { command: script })).toMatchObject({ outcome: "answered" });
    expect(JSON.parse(fs.readFileSync(argsFile, "utf8"))).toContain("web_search=cached");
    expect(readAnswerRecord(paired.id, "target_1", "rq_web_search")).toMatchObject({ profile: { webSearch: true }, admitted: true, requester: null });
  } finally {
    await server.close();
  }
});
test("the member limit declines a member past it, per chat, and never counts the owner or admins", async () => {
  const completions: { reason?: string; detail?: string | null; retry_after_s?: number | null }[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body as never);
    return { body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } };
  });
  const script = stub(
    `const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`,
  );
  const ask = (n: number, requester: Record<string, unknown> | null, chat = "chat_key_aaaaaaaaaaaa", target?: Partial<PairedRelay["targets"][number]>, triggerAuthorKey?: string) => {
    const paired = relay(`${server.origin}/v1`);
    paired.targets[0] = { ...paired.targets[0]!, id: "target_limit", memberLimitPerHour: 2, ...target };
    const input = askedBy(sampleRequest.input, triggerAuthorKey ? { key: triggerAuthorKey } : requester);
    return runClaimedRequest(paired, {
      ...sampleRequest, request_id: `rq_limit_${n}`, target_id: paired.targets[0]!.id, chat: { key: chat },
      input: { ...input, requester },
    }, undefined, { command: script });
  };
  const member = { key: "u_m", is_admin: false, can_restrict_members: false, can_delete_messages: false, is_owner: false, is_anonymous_admin: false };
  try {
    expect(await ask(1, member)).toMatchObject({ outcome: "answered" });
    expect(await ask(2, member)).toMatchObject({ outcome: "answered" });
    const third = await ask(3, member);
    expect(third).toMatchObject({ outcome: "declined", reason: "member_limit", detail: memberLimitDetail(2) });
    const retry = (third as { retry_after_s: number }).retry_after_s;
    expect(retry).toBeGreaterThan(3500);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(readAnswerRecord("relay_1", "target_limit", "rq_limit_3")).toMatchObject({
      outcome: "declined:member_limit", admitted: false, chatKey: "chat_key_aaaaaaaaaaaa",
      requester: member,
    });
    // Another chat counts on its own; admins and the owner are not counted.
    expect(await ask(4, member, "chat_key_bbbbbbbbbbbb")).toMatchObject({ outcome: "answered" });
    expect(await ask(5, { ...member, is_admin: true })).toMatchObject({ outcome: "answered" });
    expect(await ask(6, { ...member, is_owner: true })).toMatchObject({ outcome: "answered" });
    const spoofedOwner = { ...member, key: "claimed-owner", is_admin: true, is_owner: true };
    expect(await ask(15, member, "chat_key_cccccccccccc", { memberLimitPerHour: 1 })).toMatchObject({ outcome: "answered" });
    expect(await ask(16, spoofedOwner, "chat_key_cccccccccccc", { memberLimitPerHour: 1 }, member.key)).toMatchObject({ outcome: "declined", reason: "invalid_request" });
    // Another member is not affected; 0 and null are no limit; no requester block is never counted.
    expect(await ask(7, { ...member, key: "u_other" })).toMatchObject({ outcome: "answered" });
    expect(await ask(8, member, undefined, { memberLimitPerHour: 0 })).toMatchObject({ outcome: "answered" });
    expect(await ask(9, member, undefined, { memberLimitPerHour: null })).toMatchObject({ outcome: "answered" });
    expect(await ask(10, null)).toMatchObject({ outcome: "answered" });
    // A former admin or owner starts their member count with their first member run.
    const roleChangeChat = "chat_key_changedaaaaa";
    expect(await ask(11, { ...member, is_admin: true }, roleChangeChat, { memberLimitPerHour: 1 })).toMatchObject({ outcome: "answered" });
    expect(await ask(12, { ...member, is_owner: true }, roleChangeChat, { memberLimitPerHour: 1 })).toMatchObject({ outcome: "answered" });
    expect(await ask(13, member, roleChangeChat, { memberLimitPerHour: 1 })).toMatchObject({ outcome: "answered" });
    expect(await ask(14, member, roleChangeChat, { memberLimitPerHour: 1 })).toMatchObject({ outcome: "declined", reason: "member_limit" });
    expect(completions.filter((body) => body.reason === "member_limit")).toHaveLength(2);
  } finally {
    await server.close();
  }
}, 60_000);

test("conflicting owner and admin claims are refused before member admission", async () => {
  const server = await startTestRelay((req) => ({ body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } }));
  const script = stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`);
  try {
    const paired = relay(`${server.origin}/v1`);
    paired.targets[0]!.id = "target_claimed_member";
    paired.targets[0]!.memberLimitPerHour = 1;
    const conflicting = { key: "claimed-owner", is_admin: true, can_restrict_members: true, can_delete_messages: true,
      is_owner: true, is_anonymous_admin: false };
    const request = (id: string, requester: typeof conflicting) => ({
      ...sampleRequest, request_id: id, target_id: paired.targets[0]!.id, chat: { key: "chat_key_claimed_member" },
      input: { ...sampleRequest.input, requester },
    });
    expect(await runClaimedRequest(paired, request("rq_claimed_member_1", conflicting), undefined, { command: script })).toMatchObject({ outcome: "declined", reason: "invalid_request" });
    expect(readAnswerRecord(paired.id, paired.targets[0]!.id, "rq_claimed_member_1")?.requester).toBeNull();
    const next = await runClaimedRequest(paired, request("rq_claimed_member_2", { ...conflicting, key: "u1", is_owner: false, is_admin: false }), undefined, { command: script });
    expect(next).toMatchObject({ outcome: "answered" });
  } finally { await server.close(); }
}, 30_000);

test("pre-launch capacity and drain declines leave the member's allowance available", async () => {
  const { drainFile, writeDrain, releaseDrain } = await import("@/lib/selfUpdate/drain");
  const server = await startTestRelay(() => ({ body: { status: "accepted", duplicate: false } }));
  const paired = relay(`${server.origin}/v1`);
  paired.id = "relay_admission";
  paired.targets[0]!.memberLimitPerHour = 2;
  const requester = { key: "u_member", is_admin: false, can_restrict_members: false, can_delete_messages: false, is_anonymous_admin: false, is_owner: false };
  const request = (id: string) => ({ ...sampleRequest, request_id: id, chat: { key: "chat_key_admissionaa" }, input: askedBy(sampleRequest.input, requester) });
  const command = stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`);
  const previous = accountManager.resolveHeadlessSpawn;
  try {
    accountManager.resolveHeadlessSpawn = (() => ({ kind: "exhausted", resetsAt: null })) as typeof previous;
    expect(await runClaimedRequest(paired, request("rq_before_capacity"), undefined, { command })).toMatchObject({ outcome: "declined", reason: "no_capacity" });
    // Acquire the drain after reservation/account selection, exercising the
    // second check immediately before the profile and child are built.
    accountManager.resolveHeadlessSpawn = (() => {
      writeDrain(drainFile(), { id: "admission-hold", target: "a".repeat(40), since: new Date().toISOString(), until: 0, persistent: true });
      return { kind: "available", account };
    }) as typeof previous;
    expect(await runClaimedRequest(paired, { ...request("rq_before_drain"), deadline_at: new Date(Date.now() + 10500).toISOString() }, undefined, { command })).toMatchObject({ outcome: "declined", reason: "busy" });
    releaseDrain(drainFile(), "admission-hold");
    accountManager.resolveHeadlessSpawn = previous;
    for (const id of ["rq_before_capacity", "rq_before_drain"])
      expect(readAnswerRecord(paired.id, "target_1", id)?.admitted).toBe(false);
    for (const id of ["rq_after_capacity", "rq_after_drain"])
      expect(await runClaimedRequest(paired, request(id), undefined, { command })).toMatchObject({ outcome: "answered" });
    expect(await runClaimedRequest(paired, request("rq_after_allowance"), undefined, { command })).toMatchObject({ outcome: "declined", reason: "member_limit" });
  } finally {
    accountManager.resolveHeadlessSpawn = previous;
    releaseDrain(drainFile(), "admission-hold");
    await server.close();
  }
});

test("launched hand-offs, failed agents and running agents each consume the member limit", async () => {
  const server = await startTestRelay(() => ({ body: { status: "accepted", duplicate: false } }));
  const paired = relay(`${server.origin}/v1`);
  paired.id = "relay_count_launched";
  paired.targets[0] = { ...paired.targets[0]!, concurrency: 2, memberLimitPerHour: 1 };
  const requester = { key: "u_member", is_admin: false, can_restrict_members: false, can_delete_messages: false, is_anonymous_admin: false, is_owner: false };
  const request = (id: string, chatKey: string) => ({ ...contextRequest, request_id: id, chat: { key: chatKey }, input: askedBy(contextRequest.input, requester) });
  const handoff = handoffStub(path.join(root, "admission-handoff"));
  const failure = stub("process.exit(1)");
  const release = path.join(root, "admission-release");
  const running = stub(`const a=process.argv.slice(2);await Bun.stdin.text();while(!await Bun.file(${JSON.stringify(release)}).exists())await Bun.sleep(10);await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`);
  let pending: ReturnType<typeof runClaimedRequest> | undefined;
  try {
    for (const [kind, command, outcome] of [
      ["handoff", handoff, "declined"], ["failed", failure, "failed"],
    ] as const) {
      const chat = `chat_key_${kind}_aaaaa`;
      const id = `rq_launched_${kind}`;
      expect(await runClaimedRequest(paired, request(id, chat), undefined, { command })).toMatchObject({ outcome, reason: kind === "handoff" ? "handoff" : "agent_error" });
      expect(readAnswerRecord(paired.id, "target_1", id)?.admitted).toBe(true);
      expect(await runClaimedRequest(paired, request(`${id}_limited`, chat), undefined, { command })).toMatchObject({ outcome: "declined", reason: "member_limit" });
    }
    const chat = "chat_key_runningaaaa";
    pending = runClaimedRequest(paired, request("rq_launched_running", chat), undefined, { command: running });
    const deadline = Date.now() + 5000;
    while (!readAnswerRecord(paired.id, "target_1", "rq_launched_running")?.admitted && Date.now() < deadline) await Bun.sleep(10);
    expect(readAnswerRecord(paired.id, "target_1", "rq_launched_running")).toMatchObject({ state: "running", admitted: true });
    expect(countMemberAnswers({ relayId: paired.id, targetId: "target_1", chatKey: chat, requesterKey: requester.key, sinceMs: Date.now() - 3600000 }).count).toBe(1);
    expect(await runClaimedRequest(paired, request("rq_running_limited", chat), undefined, { command: running })).toMatchObject({ outcome: "declined", reason: "member_limit" });
  } finally {
    fs.writeFileSync(release, "release");
    await pending;
    await server.close();
  }
}, 30_000);

test("service-built roles answer and the real runner and poller emit cross-check bodies", async () => {
  const { ensureExternalRelayPollers, stopExternalRelayPollers } = await import("./poller");
  const completions: unknown[] = [];
  let claimBody: unknown;
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/targets")) return { body: { targets: [{ target_id: "t_target", name: "Target", answered_by: "install", fallback: "service" }] } };
    if (req.url?.endsWith("/claim")) {
      claimBody = body;
      stopExternalRelayPollers();
      return { status: 204 };
    }
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`);
  paired.id = "relay_wire";
  paired.targets[0] = { ...paired.targets[0]!, id: "t_target", memberLimitPerHour: null };
  const command = stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Done',reply_to:null}));`);
  const fixture = (role: string) => serviceClaims.find(({ name }) => name === `claimed_rc_${role}.json`)!.body.request;
  try {
    for (const role of ["member", "admin", "owner", "anonymous_admin"]) {
      const request = { ...fixture(role), request_id: `rq_wire_${role}` };
      expect(await runClaimedRequest(paired, request, undefined, { command })).toMatchObject({ outcome: "answered" });
      expect(readAnswerRecord(paired.id, "t_target", request.request_id)).toMatchObject({
        requester: request.input.requester, input: request.input, admitted: true,
      });
    }
    const member = fixture("member");
    const handoff = await runClaimedRequest(paired, { ...member, request_id: "rq_wire_handoff" }, undefined, { command: handoffStub(path.join(root, "wire-handoff-seen")) });
    expect(handoff).toMatchObject({ outcome: "declined", reason: "handoff", detail: HANDOFF_DETAIL, retry_after_s: null });

    paired.id = "relay_wire_limit";
    paired.targets[0]!.memberLimitPerHour = 1;
    expect(await runClaimedRequest(paired, { ...member, request_id: "rq_wire_first" }, undefined, { command })).toMatchObject({ outcome: "answered" });
    const limited = await runClaimedRequest(paired, { ...member, request_id: "rq_wire_limit" }, undefined, { command });
    expect(limited).toMatchObject({ outcome: "declined", reason: "member_limit", detail: "This member reached 1 answer in the last hour in this chat." });
    expect(limited?.outcome === "declined" && limited.retry_after_s).toBeGreaterThan(3500);
    expect(limited?.outcome === "declined" && [...limited.detail!].length).toBeLessThanOrEqual(200);
    // These fixtures use the same key as the counted member; the role flags exempt them.
    for (const role of ["admin", "owner"])
      expect(await runClaimedRequest(paired, { ...fixture(role), request_id: `rq_wire_exempt_${role}`, input: askedBy(fixture(role).input, { ...fixture(role).input.requester, key: member.input.requester.key }) }, undefined, { command })).toMatchObject({ outcome: "answered" });

    updateRelayStore((store) => ({ ...store, relays: [paired] }));
    ensureExternalRelayPollers();
    const deadline = Date.now() + 5000;
    while (!claimBody && Date.now() < deadline) await Bun.sleep(10);
    expect(claimBody).toEqual({ wait_s: 25, kinds: ["answer"], features: ["requester_context", "relay_tool_calls", "relay_tool_actions", "request_deadline", "relay_guest_answers"], slots: [{ target_id: "t_target", free: 1 }] });
    const expected = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../../../evidence/external-relay/install_completions.json"), "utf8"));
    expect(handoff).toEqual(expected.handoff);
    expect(claimBody).toEqual(JSON.parse(deadlineNegotiatedCapture(JSON.stringify(expected))).claim_body);
    // The absolute retry duration depends on the clock between launches.
    // Check its range above and compare the stable wire fields here.
    expect({ ...limited, retry_after_s: expected.member_limit.retry_after_s }).toEqual(expected.member_limit);
    expect(completions.filter((body) => ["handoff", "member_limit"].includes((body as { reason?: string }).reason ?? "")))
      .toEqual([handoff, limited]);
    if (process.env.LLV_RELAY_WIRE_OUTPUT) {
      fs.mkdirSync(path.dirname(process.env.LLV_RELAY_WIRE_OUTPUT), { recursive: true });
      fs.writeFileSync(process.env.LLV_RELAY_WIRE_OUTPUT, JSON.stringify({
        handoff, member_limit: limited, claim_body: claimBody,
        completions_on_wire: completions.filter((body) => ["handoff", "member_limit"].includes((body as { reason?: string }).reason ?? "")),
      }, null, 2) + "\n");
    }
  } finally {
    stopExternalRelayPollers();
    await server.close();
  }
}, 60_000);

// Slice 2a uses the real launchDetached command and relayCall HTTP seams.
function loopStub(plan: string, seen: string) {
  return stub(`import fs from 'node:fs';const a=process.argv.slice(2);const p=await Bun.stdin.text();
const schema=JSON.parse(fs.readFileSync(a[a.indexOf('--output-schema')+1],'utf8'));
const round=Number(p.match(/This is round (\\d+) of 8/)?.[1]??1);
const results=JSON.parse(p.match(/<tool_results>\\n([^]*?)\\n<\\/tool_results>/)?.[1]??'[]');
const final=!schema.properties.calls;
fs.appendFileSync(${JSON.stringify(seen)},JSON.stringify({round,prompt:p,schema,cwd:process.cwd()})+'\\n');
const call=(tool='search_docs',args={query:'meetup'},cursor=null)=>({tool,arguments:JSON.stringify(args),cursor});
const reply={action:'reply',text:'The meetup is Friday.',reply_to:'m_b40b71a0a9d43622ee0e2e6a',...(final?{}:{calls:[]})};
const answer=(()=>{${plan}})();
if(answer!==undefined)await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(answer));`);
}
const oneCallPlan = `return round===1?{action:'call',text:'',reply_to:null,calls:[call()]}:reply;`;
type WireCall = ReturnType<typeof callBody>;
async function runLoopCase(options: {
  chainConversations?: boolean;
  live?: { engine: "codex" | "claude"; home: string };
  role?: string; request?: ReturnType<typeof x1Request>; plan?: string;
  response?: (body: WireCall, attempt: number) => { status?: number; body?: unknown; drop?: boolean } | Promise<{ status?: number; body?: unknown; drop?: boolean }>;
  completeResponse?: (body: unknown, attempt: number) => { status?: number; body?: unknown };
  runtime?: ToolLoopRuntime & { ownerPorts?: import("./ownerRun").OwnerRunPorts };
  relayId?: string; ownerTier?: boolean; owner?: PairedRelay["owner"];
  reverseReadArrival?: boolean;
  heartbeatResponse?: (seq: number) => { status?: number; body?: unknown };
  features?: string[];
}) {
  setRelaySwitch("chain_conversations", options.chainConversations === true);
  const request = options.request ?? { ...x1Request(options.role ?? "member"), request_id: `loop_${crypto.randomUUID()}` };
  const calls: WireCall[] = [];
  const events: string[] = [];
  const heartbeats: unknown[] = [];
  const completions: unknown[] = [];
  const seen = path.join(root, `loop-seen-${crypto.randomUUID()}`);
  const originalHttpRequest = http.request;
  let releaseFirstSend: (() => void) | undefined;
  let toolPosts = 0;
  if (options.reverseReadArrival) http.request = ((...args: Parameters<typeof http.request>) => {
    const outgoing = originalHttpRequest(...args);
    const requestOptions = args[0] as http.RequestOptions;
    if (requestOptions.path?.endsWith("/tool-calls") && toolPosts++ === 0) {
      const end = outgoing.end;
      outgoing.end = ((...endArgs: Parameters<typeof outgoing.end>) => {
        releaseFirstSend = () => { end.apply(outgoing, endArgs); };
        return outgoing;
      }) as typeof outgoing.end;
    }
    return outgoing;
  }) as typeof http.request;
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/heartbeat")) {
      const seq = (body as { seq: number }).seq;
      events.push(`beat:${seq}`);
      heartbeats.push(body);
      if (options.heartbeatResponse) return options.heartbeatResponse(seq);
    }
    if (req.url?.endsWith("/complete")) { completions.push(body); if (options.completeResponse) return options.completeResponse(body, completions.length); }
    if (req.url?.endsWith("/tool-calls")) {
      events.push("call");
      calls.push(body as WireCall);
      if (calls.length === 1) releaseFirstSend?.();
      return options.response ? await options.response(body as WireCall, calls.length) : {
        body: { ...x1Results.ok, call_id: (body as WireCall).call_id, calls_remaining: 16 - new Set(calls.map((call) => call.call_id)).size },
      };
    }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`);
  if (options.features) paired.features = options.features;
  if (options.owner) paired.owner = options.owner;
  paired.id = options.relayId ?? `loop_${crypto.randomUUID()}`;
  paired.targets[0] = { ...paired.targets[0]!, id: request.target_id, memberLimitPerHour: null, ...(options.ownerTier !== undefined ? { ownerTier: options.ownerTier } : {}) };
  const previousSelection = accountManager.resolveHeadlessSpawn;
  const restoreFeatures = options.live ? setCodexFeatureReaderForTest(undefined) : undefined;
  if (options.live) {
    paired.targets[0] = { ...paired.targets[0]!, engine: options.live.engine,
      model: options.live.engine === "codex" ? "gpt-6-sol" : "haiku", effort: "low", hardCapMinutes: 2 };
    const liveAccount: AccountContext = { engine: options.live.engine, accountId: `synthetic_probe_${options.live.engine}`, kind: "managed",
      home: options.live.home, transcriptRoot: root, env: { ...process.env } };
    accountManager.resolveHeadlessSpawn = (() => ({ kind: "available", account: liveAccount })) as typeof previousSelection;
  }
  try {
    const requestClaims = externalRelayFile("requests");
    fs.rmSync(requestClaims, { force: true });
    fs.rmSync(`${requestClaims}.lock`, { force: true });
    const completion = await runClaimedRequest(paired, request, undefined, { ...(options.live ? {} : { command: loopStub(options.plan ?? oneCallPlan, seen) }),
      sleep: async () => {}, ...options.runtime });
    const rounds = fs.existsSync(seen) ? fs.readFileSync(seen, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    expect(events.indexOf("beat:1")).toBeLessThan(events.indexOf("call") === -1 ? Infinity : events.indexOf("call"));
    expect(readRunLedger().runs).toEqual([]);
    return { completion, calls, events, heartbeats, rounds, completions, paired, request,
      record: readAnswerRecord(paired.id, request.target_id, request.request_id) };
  } finally { http.request = originalHttpRequest; restoreFeatures?.(); accountManager.resolveHeadlessSpawn = previousSelection; await server.close(); }
}

for (const role of ["member", "admin", "owner", "anonymous_admin", "admin_owner_member", "actions_admin"])
  test(`X1 ${role} claim completes through the read loop`, async () => {
    const run = await runLoopCase({ role });
    expect(run.completion).toMatchObject({ outcome: "answered" });
    expect(run.calls).toHaveLength(1);
    expect(run.rounds).toHaveLength(2);
    expect(run.record).toMatchObject({ rounds: 2, toolCalls: [{ round: 1, tool: "search_docs", status: "ok", local: false }] });
    const stored = JSON.stringify(run.record);
    for (const secret of [run.calls[0]!.call_id, run.request.lease_id, run.paired.credential, x1Results.ok!.output]) expect(stored).not.toContain(secret);
    expect(run.record!.toolCalls![0]).not.toHaveProperty("arguments");
  });

for (const [name, sample] of Object.entries(x1Results))
  test(`X1 result ${name} crosses the runner projection`, async () => {
    // Even an unexpected action result must end calling safely; no action is sent.
    const run = await runLoopCase({
      response: (body, attempt) => ({ body: { ...(sample.status === "pending" && attempt > 1 ? x1Results.ok : sample), tool: "search_docs", call_id: body.call_id } }),
    });
    expect(run.completion).toMatchObject({ outcome: "answered" });
    const prompt = run.rounds[1].prompt as string;
    const projected = JSON.parse(prompt.match(/<tool_results>\n([^]*?)\n<\/tool_results>/)![1]!)[0];
    if (sample.audience) {
      expect(projected).toMatchObject({ status: "denied", code: "not_permitted", output: "" });
      expect(run.record!.toolCalls![0]!.withheld).toBe(true);
      expect(run.calls).toHaveLength(1);
    } else if (sample.status === "pending") {
      expect(run.calls).toHaveLength(2);
      expect(run.calls[1]).toEqual(run.calls[0]);
      expect(projected.output).toBe(x1Results.ok!.output);
    } else {
      expect(projected.status).toBe(sample.status);
      expect(projected.output).toBe(sample.output);
      if (sample.code) expect(projected.code).toBe(sample.code);
      expect(run.calls).toHaveLength(name === "unavailable" ? 3 : 1);
    }
    if (sample.delivered || sample.status === "outcome_unknown" || sample.code === "too_many_calls")
      expect(run.rounds[1].schema).toEqual(handoffAnswerSchema);
  });

for (const [name, envelope] of Object.entries(x1Errors).filter(([name]) => name !== "handoff_after_action"))
  test(`X1 transport ${name} uses the production HTTP path`, async () => {
    const waits: number[] = [];
    const run = await runLoopCase({ response: () => envelope, runtime: { sleep: async (ms) => { waits.push(ms); } } });
    if (["lease_lost", "not_found"].includes(name)) {
      expect(run.completion).toBeNull();
      expect(run.completions).toEqual([]);
      expect(run.record?.outcome).toBe("lease_lost");
    } else {
      expect(run.completion).toMatchObject({ outcome: "answered" });
      expect(run.rounds[1].prompt).toContain(`"code":"${name}"`);
      if (["unauthorized", "unsupported_version"].includes(name)) expect(run.rounds[1].schema).toEqual(handoffAnswerSchema);
      if (name === "rate_limited") expect(waits).toEqual([60000, 60000, 60000]);
    }
  });

for (const rejection of ["unauthorized", "unsupported_version"])
  test(`${rejection} cancels a sibling poll wait and completes one normal final round`, async () => {
    let waiting!: () => void;
    const siblingWaiting = new Promise<void>((resolve) => { waiting = resolve; });
    const run = await runLoopCase({
      plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('search_docs',{query:'reject'}),call('search_docs',{query:'sibling'})]}:reply;`,
      response: async (body) => {
        if ("arguments" in body && body.arguments?.query === "reject") {
          await siblingWaiting;
          return x1Errors[rejection]!;
        }
        return { body: { ...x1Results.pending, tool: "search_docs", call_id: body.call_id, retry_after_s: 60 } };
      },
      runtime: { sleep: async (ms, signal) => { waiting(); await toolSleep(ms, signal); } },
    });
    expect(run.calls).toHaveLength(2);
    expect(run.completions).toHaveLength(1);
    expect(run.completion).toMatchObject({ outcome: "answered" });
    expect(run.rounds).toHaveLength(2);
    expect(run.rounds[1].schema).toEqual(handoffAnswerSchema);
    expect(run.record?.outcome).toBe("answered");
    expect(run.record?.toolCalls?.map((call) => call.code)).toEqual([rejection, rejection]);
  });

test("exhausting the call budget still polls an already admitted read", async () => {
  const run = await runLoopCase({ response: (body, attempt) => ({ body: {
    ...(attempt === 1 ? x1Results.pending : x1Results.ok), tool: "search_docs", call_id: body.call_id, calls_remaining: 0,
  } }) });
  expect(run.calls).toHaveLength(2);
  expect(run.calls[0]).toEqual(run.calls[1]);
  expect(run.completions).toHaveLength(1);
  expect(run.completion).toMatchObject({ outcome: "answered" });
  expect(run.rounds[1].schema).toEqual(handoffAnswerSchema);
  expect(run.rounds[1].prompt).toContain(x1Results.ok!.output.replaceAll('"', '\\"'));
});

test("six requested calls send four, invalid arguments and forbidden tools stay local", async () => {
  const run = await runLoopCase({ plan: `return round===1?{action:'call',text:'',reply_to:null,calls:Array.from({length:6},(_,i)=>call('search_docs',{query:String(i)}))}:reply;` });
  expect(run.calls).toHaveLength(4);
  expect(run.record!.toolCalls!.slice(4).map((item) => item.code)).toEqual(["too_many_calls", "too_many_calls"]);
  const local = await runLoopCase({ plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('missing'),{tool:'search_docs',arguments:'[]',cursor:null},call('search_docs',{},'invented'),call('search_docs',{query:'x'.repeat(65536)})]}:reply;` });
  expect(local.calls).toHaveLength(0);
  expect(local.record!.toolCalls!.map((item) => item.code)).toEqual(["not_permitted", "invalid_arguments", "invalid_arguments", "invalid_arguments"]);
});
test("sixteen calls force a final schema, and sparse calls force round eight", async () => {
  for (const n of [1, 4]) {
    const run = await runLoopCase({ plan: `return final?reply:{action:'call',text:'',reply_to:null,calls:Array.from({length:${n}},(_,i)=>call('search_docs',{query:round+'-'+i}))};` });
    expect(run.calls).toHaveLength(n === 4 ? 16 : 7);
    expect(run.rounds).toHaveLength(n === 4 ? 5 : 8);
    expect(run.rounds.at(-1).schema).toEqual(handoffAnswerSchema);
  }
});
test("repeat calls use the local result, empty calls force the next round final", async () => {
  const run = await runLoopCase({ plan: `return round<=2?{action:'call',text:'',reply_to:null,calls:[call()]}:reply;` });
  expect(run.calls).toHaveLength(1);
  const empty = await runLoopCase({ plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[]}:reply;` });
  expect(empty.calls).toHaveLength(0);
  expect(empty.rounds[1].schema).toEqual(handoffAnswerSchema);
});
test("a pending read stops at 330 seconds through the wait seam", async () => {
  let clock = 0;
  const run = await runLoopCase({ response: (body) => ({ body: { ...x1Results.pending, tool: "search_docs", call_id: body.call_id } }),
    runtime: { now: () => clock, sleep: async (ms) => { clock += ms; } } });
  expect(clock).toBe(330000);
  expect(run.rounds[1].prompt).toContain("The read did not finish.");
});
test("only 64 KiB of distinct outputs reaches subsequent prompts", async () => {
  const run = await runLoopCase({
    plan: `return final?reply:{action:'call',text:'',reply_to:null,calls:Array.from({length:4},(_,i)=>call('search_docs',{query:round+'-'+i}))};`,
    response: (body) => ({ body: { ...x1Results.ok, call_id: body.call_id, output: "😀".repeat(16000), calls_remaining: 16 } }),
  });
  const prompt = run.rounds.at(-1).prompt as string;
  const results = JSON.parse(prompt.match(/<tool_results>\n([^]*?)\n<\/tool_results>/)![1]!);
  expect(results.reduce((bytes: number, result: { output: string }) => bytes + Buffer.byteLength(result.output), 0)).toBeLessThanOrEqual(65536);
  expect(results.some((result: { code?: string }) => result.code === "quota_exhausted")).toBe(true);
});
test("a later Codex round cannot reuse a previous answer file", async () => {
  const run = await runLoopCase({ plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[call()]}:undefined;` });
  expect(run.completion).toMatchObject({ outcome: "failed", reason: "agent_error" });
  expect(run.rounds[0].cwd).not.toBe(run.rounds[1].cwd);
});

test("C4 X2 marks only the stored outcome of an admitted call as replayed", () => {
  const evidence = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../../../evidence/external-relay/install_tool_loop.json"), "utf8"));
  const [media, docs, page] = evidence.calls;
  expect(media.attempts[0].request).toEqual(media.attempts[1].request);
  expect(media.attempts[0].response).toMatchObject({ status: "pending", replayed: false });
  expect(media.attempts[1].response).toMatchObject({ status: "ok", replayed: true });
  expect(docs.attempts[0].response.replayed).toBe(false);
  expect(page.attempts[0].response.replayed).toBe(false);
});

for (const reverseArrival of [false, true])
test(`X2 is generated by the real poller and runner with X1 pending and pages (${reverseArrival ? "reversed" : "normal"} arrivals)`, async () => {
  setRelaySwitch("chain_conversations", false);
  const { ensureExternalRelayPollers, stopExternalRelayPollers } = await import("./poller");
  const request = x1Request("member");
  const plannedCalls = [
    { round: 1, body: callBody(request, { tool: "get_media", arguments: { message_id: "m_b40b71a0a9d43622ee0e2e6a" } }) },
    { round: 1, body: callBody(request, { tool: "search_docs", arguments: { query: "meetup" } }) },
    { round: 2, body: callBody(request, { cursor: x1Results.cursor_page!.cursor! }) },
  ];
  // Allocate fixture slots and admission snapshots in round/model-item order.
  const calls: { round: number; attempts: { request: WireCall; x1_sample: string; response: ToolCallResult }[] }[] =
    plannedCalls.map(({ round }) => ({ round, attempts: [] }));
  const seenIds = new Set<string>();
  let admitRoundOne!: () => void;
  const roundOneAdmitted = new Promise<void>((resolve) => { admitRoundOne = resolve; });
  let claimBody: unknown;
  let heartbeat = false;
  const arrivals: string[] = [];
  const originalHttpRequest = http.request;
  let releaseFirstSend: (() => void) | undefined;
  let toolPosts = 0;
  if (reverseArrival) http.request = ((...args: Parameters<typeof http.request>) => {
    const outgoing = originalHttpRequest(...args);
    const options = args[0] as http.RequestOptions;
    if (options.path?.endsWith("/tool-calls") && toolPosts++ === 0) {
      const end = outgoing.end;
      outgoing.end = ((...endArgs: Parameters<typeof outgoing.end>) => {
        releaseFirstSend = () => { end.apply(outgoing, endArgs); };
        return outgoing;
      }) as typeof outgoing.end;
    }
    return outgoing;
  }) as typeof http.request;
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/targets")) return { body: { targets: [{ target_id: request.target_id, name: "Target", answered_by: "install", fallback: "service" }] } };
    if (req.url?.endsWith("/claim")) { claimBody = body; stopExternalRelayPollers(); return { status: 204 }; }
    if (req.url?.endsWith("/heartbeat")) heartbeat = true;
    if (req.url?.endsWith("/tool-calls")) {
      expect(heartbeat).toBe(true);
      const call = body as WireCall;
      arrivals.push("cursor" in call ? "page" : call.tool);
      if ("tool" in call && call.tool === "search_docs") releaseFirstSend?.();
      const first = !seenIds.has(call.call_id);
      seenIds.add(call.call_id);
      const index = plannedCalls.findIndex((planned) => planned.body.call_id === call.call_id);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(call).toEqual(plannedCalls[index]!.body);
      // Both concurrent reads are admitted before either can start polling.
      if (seenIds.size >= 2) admitRoundOne();
      await roundOneAdmitted;
      const sample = "cursor" in call ? "last_page" : call.tool === "search_docs" ? "ok" : first ? "pending" : "cursor_page";
      const response = { ...x1Results[sample]!, call_id: call.call_id, calls_remaining: first ? 15 - index : 14,
        replayed: !first };
      const entry = calls[index]!;
      entry.attempts.push({ request: call, x1_sample: sample, response });
      return { body: response };
    }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`);
  paired.id = "relay_x2";
  paired.targets[0] = { ...paired.targets[0]!, id: request.target_id, memberLimitPerHour: null };
  try {
    updateRelayStore((store) => ({ ...store, relays: [paired] }));
    ensureExternalRelayPollers();
    const deadline = Date.now() + 5000;
    while (!claimBody && Date.now() < deadline) await Bun.sleep(10);
    expect(claimBody).toEqual({ wait_s: 25, kinds: ["answer"], features: ["requester_context", "relay_tool_calls", "relay_tool_actions", "request_deadline", "relay_guest_answers"], slots: [{ target_id: request.target_id, free: 1 }] });
    const completion = await runClaimedRequest(paired, request, undefined, { sleep: async () => {}, command: loopStub(
      `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('get_media',{message_id:'m_b40b71a0a9d43622ee0e2e6a'}),call()]};
       if(round===2)return {action:'call',text:'',reply_to:null,calls:[call('get_media',{},results.find(r=>r.next_cursor).next_cursor)]};return reply;`,
      path.join(root, "x2-seen")) });
    expect(completion?.outcome).toBe("answered");
    if (reverseArrival) expect(arrivals.slice(0, 2)).toEqual(["search_docs", "get_media"]);
    if (completion?.outcome !== "answered") throw new Error("X2 did not answer");
    expect(completion.duration_ms).toBeGreaterThanOrEqual(0);
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const x2Rounds = fs.readFileSync(path.join(root, "x2-seen"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const hashes = { schemas: x2Rounds.slice(-3).map((r) => hash(JSON.stringify(r.schema))),
      calls: calls.flatMap((entry) => entry.attempts.map((attempt) => hash(JSON.stringify(attempt.request)))) };
    const hashFile = path.join(x1Dir, "actions-off-x2-2a-guest-schema-hashes.json");

    const output = JSON.stringify({ x1: { revision: "a0d9245bcac2c2246f29f180f8bd21aa825d478c", claim: "claimed_tools_member.json",
      claim_sha256: createHash("sha256").update(fs.readFileSync(path.join(x1Dir, "claimed_tools_member.json"))).digest("hex") },
      claim_body: claimBody, calls, completion: { ...completion, duration_ms: 0 },
      ...(JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../../../evidence/external-relay/install_tool_loop.json"), "utf8")).actions ? { actions: JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../../../evidence/external-relay/install_tool_loop.json"), "utf8")).actions } : {}) }, null, 2) + "\n";
    const readWire = JSON.parse(output);
    delete readWire.actions;
    readWire.claim_body.features = readWire.claim_body.features.filter((feature: string) => feature !== "relay_tool_actions" && feature !== "request_deadline" && feature !== "relay_guest_answers");
    const expectedHashes: { schemas: string[]; calls: string[]; wire: string; prompts?: string[] } = JSON.parse(fs.readFileSync(hashFile, "utf8"));
    delete expectedHashes.prompts;
    expect({ ...hashes, wire: hash(JSON.stringify(readWire, null, 2) + "\n") }).toEqual(expectedHashes);
    if (process.env.LLV_RELAY_WIRE_OUTPUT_TOOL_LOOP) fs.writeFileSync(process.env.LLV_RELAY_WIRE_OUTPUT_TOOL_LOOP, output);
    expect(output).toBe(deadlineNegotiatedCapture(fs.readFileSync(path.join(import.meta.dir, "../../../evidence/external-relay/install_tool_loop.json"), "utf8")));
    expect(calls[0]!.attempts[0]!.request).toEqual(calls[0]!.attempts[1]!.request);
    expect(calls[2]!.attempts[0]!.request).toEqual({ lease_id: request.lease_id, call_id: calls[2]!.attempts[0]!.request.call_id, cursor: x1Results.cursor_page!.cursor! });
  } finally { http.request = originalHttpRequest; stopExternalRelayPollers(); await server.close(); }
}, 30_000);

test("C6 re-claim sends the stored call identity under a new lease and counts the member once", async () => {
  const request = { ...x1Request("member"), request_id: "rq_reclaim_read" };
  const relayId = "relay_reclaim_read";
  let first: WireCall | undefined;
  let executions = 0;
  const lost = await runLoopCase({ request, relayId, response: (body) => {
    first = body; executions++; return x1Errors.lease_lost!;
  } });
  expect(lost.completion).toBeNull();
  const reclaimed = await runLoopCase({ request: { ...request, lease_id: "b".repeat(64) }, relayId,
    response: (body) => {
      expect(body.call_id).toBe(first!.call_id);
      if (body.call_id !== first!.call_id) executions++;
      return { body: { ...x1Results.ok, call_id: body.call_id, replayed: true } };
    } });
  expect(reclaimed.completion).toMatchObject({ outcome: "answered" });
  expect(executions).toBe(1);
  expect(countMemberAnswers({ relayId, targetId: request.target_id, chatKey: request.chat!.key,
    requesterKey: request.input.requester!.key, sinceMs: Date.now() - 3600000 }).count).toBe(1);
});

test("heartbeats span the pending phase between child rounds", async () => {
  const request = { ...x1Request("member"), request_id: "rq_pending_beats",
    liveness: { ...x1Request("member").liveness, heartbeat_interval_s: 2 } };
  const run = await runLoopCase({ request, response: (body, attempt) => ({ body: {
    ...(attempt === 1 ? x1Results.pending : x1Results.ok), tool: "search_docs", call_id: body.call_id,
  } }), runtime: { sleep: async (ms) => { await Bun.sleep(ms); } } });
  expect(run.events.indexOf("beat:2")).toBeGreaterThan(run.events.indexOf("call"));
  expect(run.events).toContain("beat:3");
  expect(run.calls[0]).toEqual(run.calls[1]);
}, 20_000);

test("a stalled lease aborts a call phase and sends no completion", async () => {
  const request = { ...x1Request("member"), request_id: "rq_stalled_call",
    liveness: { ...x1Request("member").liveness, heartbeat_interval_s: 2, stall_window_s: 10 } };
  const run = await runLoopCase({ request, response: async (body) => {
    await Bun.sleep(12000); return { body: { ...x1Results.ok, call_id: body.call_id } };
  }, heartbeatResponse: (seq) => seq === 1 ? { body: { status: "ok" } } : { status: 503 } });
  expect(run.completion).toBeNull();
  expect(run.completions).toEqual([]);
  expect(run.record!.outcome).toBe("lease_lost");
}, 25_000);

for (const role of ["admin", "owner", "anonymous_admin"])
  test(`audience projection for ${role} permits only its own flags`, async () => {
    for (const audience of ["admin", "owner"] as const) {
      const sample = x1Results[audience]!;
      const run = await runLoopCase({ role, response: (body) => ({ body: { ...sample, tool: "search_docs", call_id: body.call_id } }) });
      const allowed = audience === "admin" || role === "owner";
      expect(run.record!.toolCalls![0]!.withheld).toBe(!allowed);
      const result = JSON.parse(run.rounds[1].prompt.match(/<tool_results>\n([^]*?)\n<\/tool_results>/)[1])[0];
      expect(result.output).toBe(allowed ? sample.output : "");
    }
  });

test("legacy requests can reply through the reader loop without any service calls", async () => {
  setRelaySwitch("chain_conversations", false);
  for (const fixture of serviceClaims) {
    const request = requestSchema.parse(fixture.body.request);
    const run = await runLoopCase({ request, plan: "return reply;" });
    expect(run.completion).toMatchObject({ outcome: "answered" });
    expect(run.calls).toEqual([]);
    expect(run.record).toMatchObject({ rounds: 1, toolCalls: [], profile: { pageRead: true } });
  }
  const readRequest = x1Request("member");
  const request = { ...readRequest, request_id: "rq_handoff_only", input: { ...readRequest.input, tool_guidance: null,
    tools: readRequest.input.tools!.map((tool) => ({ name: tool.name, summary: tool.summary, mode: "handoff" as const })) } };
  const run = await runLoopCase({ request, plan: "return reply;" });
  expect(run.calls).toEqual([]);
  expect(run.completion).toMatchObject({ outcome: "answered" });
  expect(run.record).toMatchObject({ rounds: 1, toolCalls: [] });
});

test("concurrent reads settle in model order with at most four in flight", async () => {
  let active = 0;
  let maximum = 0;
  const run = await runLoopCase({ plan: `return round===1?{action:'call',text:'',reply_to:null,calls:Array.from({length:4},(_,i)=>call('search_docs',{query:String(i)}))}:reply;`,
    response: async (body) => {
      active++; maximum = Math.max(maximum, active);
      const query = "arguments" in body ? body.arguments!.query as string : "";
      await Bun.sleep((4 - Number(query)) * 20); active--;
      return { body: { ...x1Results.ok, call_id: body.call_id, output: query, calls_remaining: 12 } };
    } });
  expect(maximum).toBe(4);
  const results = JSON.parse(run.rounds[1].prompt.match(/<tool_results>\n([^]*?)\n<\/tool_results>/)[1]);
  expect(results.map((item: { output: string }) => item.output)).toEqual(["0", "1", "2", "3"]);
});

test("transport and invalid-result retries keep identical bodies", async () => {
  for (const kind of ["5xx", "bad_result", "oversize_response"]) {
    const waits: number[] = [];
    const run = await runLoopCase({ response: (body, attempt) => {
      if (attempt < 4) {
        if (kind === "5xx") return { status: 503 };
        if (kind === "oversize_response") return { body: { ...x1Results.ok, output: "x".repeat(65537), call_id: body.call_id } };
        return { body: { ...x1Results.ok, status: "unexpected", call_id: body.call_id } };
      }
      return { body: { ...x1Results.ok, call_id: body.call_id } };
    }, runtime: { sleep: async (ms) => { waits.push(ms); } } });
    expect(run.calls).toHaveLength(4);
    expect(run.calls.every((body) => JSON.stringify(body) === JSON.stringify(run.calls[0]))).toBe(true);
    expect(waits).toEqual([1000, 2000, 4000]);
    expect(run.completion).toMatchObject({ outcome: "answered" });
  }
});

test("a historical replay cannot restore the fresh remaining-call budget", async () => {
  const run = await runLoopCase({ plan: `if(final)return reply;return round<=2?{action:'call',text:'',reply_to:null,calls:[call('search_docs',{query:String(round)})]}:reply;`,
    response: (body, attempt) => ({ body: { ...x1Results.ok, call_id: body.call_id, calls_remaining: attempt === 1 ? 2 : 15, replayed: attempt === 2 } }) });
  expect(run.rounds[2].prompt).toContain("2 calls are left.");
});

// Historical captures also contain editorial prompt snapshots. Compatibility
// covers the protocol surfaces; guidance changes independently of that protocol.
function protocolSurfaces(capture: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(capture).map(([key, value]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [key, value];
    return [key, Object.fromEntries(Object.entries(value).filter(([field]) => field !== "prompts"))];
  }));
}

// Captured on the slice 2a head before changing the loop; only deterministic wire surfaces.
// Page reads add exactly one tool to each round. Require that addition, then
// compare every other schema byte with the historical role-specific captures.
test("actions OFF preserves every 2a schema and call byte with additive page reads", async () => {
  const hashes: Record<string, unknown> = {};
  for (const role of ["member", "admin", "owner", "anonymous_admin", "admin_owner_member", "actions_off"]) {
    const request = x1Request(role === "actions_off" ? "actions_admin" : role);
    if (role === "actions_off") request.input.tools = request.input.tools!.map((tool) => tool.effect === "action"
      ? { name: tool.name, summary: tool.summary, mode: "handoff" as const } : tool);
    const run = await runLoopCase({ request });
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    hashes[role] = { schemas: run.rounds.map(({ schema }) => {
      const historical = structuredClone(schema);
      const tool = historical.properties.calls.items.properties.tool;
      expect(tool.enum.filter((name: string) => name === "read_page")).toEqual(["read_page"]);
      tool.enum = tool.enum.filter((name: string) => name !== "read_page");
      return hash(JSON.stringify(historical));
    }), calls: run.calls.map((call) => hash(JSON.stringify(call))) };
    expect(run.record!.toolCalls!.every((row) => !("effect" in row))).toBe(true);
  }
  const file = path.join(x1Dir, "actions-off-2a-hashes.json");
  if (process.env.LLV_RELAY_CAPTURE_2A) fs.writeFileSync(file, JSON.stringify(hashes, null, 2) + "\n");
  expect(hashes).toEqual(protocolSurfaces(JSON.parse(fs.readFileSync(file, "utf8"))));
});

const actionPlan = (tool: string, final = "reply") =>
  `return round===1?{action:'call',text:'',reply_to:null,calls:[call('${tool}',{})]}:${final};`;
const projectionsOf = (run: Awaited<ReturnType<typeof runLoopCase>>, round = 1) =>
  JSON.parse(run.rounds[round].prompt.match(/<tool_results>\n([^]*?)\n<\/tool_results>/)[1]);

test("N1 owner switch OFF preserves v3 runner bytes with additive deadline negotiation", async () => {
  const hashes: Record<string, unknown> = {};
  setRelaySwitch("relay:owner_tools:enabled", false);
  for (const role of ["member", "admin", "owner", "anonymous_admin", "admin_owner_member", "actions_admin"]) {
    const run = await runLoopCase({ request: x1Request(role) });
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    hashes[role] = { schemas: run.rounds.map((r) => hash(JSON.stringify(r.schema))),
      calls: run.calls.map((call) => hash(JSON.stringify(call))) };
  }
  hashes.claim = JSON.stringify(relayClaimCapabilities({ features: ["relay_owner_tools"] }));
  const output = JSON.stringify(hashes, null, 2) + "\n";
  if (process.env.LLV_RELAY_CAPTURE_OWNER_N1) fs.writeFileSync(process.env.LLV_RELAY_CAPTURE_OWNER_N1, output);
  else {
    const expected = JSON.parse(fs.readFileSync(path.join(x1Dir, "owner-tools-off-runner-guest-schema-hashes.json"), "utf8"));
    const claim = JSON.parse(expected.claim);
    claim.features.push("request_deadline", "relay_guest_answers");
    expected.claim = JSON.stringify(claim);
    expect(hashes).toEqual(protocolSurfaces(expected));
  }
});

const ownerFeatures = ["requester_context", "relay_tool_calls", "relay_tool_actions", "relay_owner_tools"];
const ownerRateLimit = (seconds = 7) => ({ status: 429,
  body: { error: { code: "rate_limited", message: "rate limited", retry_after_s: seconds } } });
const ownerResponse = (body: WireCall, overrides: Partial<ToolCallResult> = {}) => ({ body: {
  call_id: body.call_id, tool: "tool" in body ? body.tool : "owner_list_grid_chats", status: "ok", output: "[]",
  truncated: false, effect: "tool" in body && ["owner_list_grids", "owner_list_grid_chats"].includes(body.tool!) ? "read" : "action",
  delivered: false, replayed: false, calls_remaining: 15, audience: "owner", ...overrides,
} });

test("both owner switches preserve non-owner relay runs and reject offered owner tools", async () => {
  setRelaySwitch("relay:owner_tools:enabled", true);
  let launches = 0;
  const runtime = { ownerPorts: {
    launch: async () => { launches++; throw Error("non-owner must not launch"); },
    observe: async () => ({ state: "running" as const }), stop: async () => {},
  } };
  try {
    for (const role of ["member", "admin", "anonymous_admin"]) {
      const request = ownerRequest(`both_switches_${role}`);
      const input = x1Request(role).input;
      request.input.requester = input.requester;
      request.input.conversation = input.conversation;
      const options = { request, features: ownerFeatures, runtime,
        plan: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('owner_create_grid',{body:{name:'Grid A'}})]};return {action:'reply',text:'Done',reply_to:null,calls:[]};` };
      const off = await runLoopCase({ ...options, ownerTier: false });
      const on = await runLoopCase({ ...options, ownerTier: true });
      expect(on.completion).toMatchObject({ outcome: "answered" });
      expect({ ...on.completion, duration_ms: 0 }).toEqual({ ...off.completion, duration_ms: 0 });
      // The two runs read the wall clock a moment apart; the rest of each surface must match exactly.
      const withoutClock = (text: string) => text.replace(/<owner_clock>\n[^\n]*\n<\/owner_clock>/u, "<owner_clock/>");
      const surfaces = (run: typeof on) => run.rounds.map(({ prompt, schema }) => ({ prompt: withoutClock(prompt), schema }));
      expect(surfaces(on)).toEqual(surfaces(off));
      expect(on.calls).toEqual([]);
      expect(on.record!.profile).not.toHaveProperty("owner");
      expect(on.rounds[0].schema.properties.calls.items.properties.tool.enum).not.toContain("owner_create_grid");
      expect(projectionsOf(on)[0]).toMatchObject({ status: "denied", code: "not_permitted" });
    }
    expect(launches).toBe(0);
  } finally { setRelaySwitch("relay:owner_tools:enabled", false); }
});

test("E3 owner pure 429 ceiling refunds its debit and permits completion with handoff", async () => {
  setRelaySwitch("relay:owner_tools:enabled", true);
  try {
    const run = await runLoopCase({ request: ownerRequest("owner_refund_regression"), features: ownerFeatures,
      plan: `if(round<=2)return {action:'call',text:'',reply_to:null,calls:[call('owner_create_grid',{body:{name:'Grid A'}})]};return {action:'handoff',text:'',reply_to:null,calls:[]};`,
      response: () => ownerRateLimit(), runtime: { sleep: async () => {} } });
    expect(run.completion).toMatchObject({ outcome: "declined", reason: "handoff" });
    expect(run.calls).toHaveLength(4); expect(run.rounds[1].prompt.includes("16 calls are left.")).toBe(true);
  } finally { setRelaySwitch("relay:owner_tools:enabled", false); }
});

for (const refusal of ["malformed", "too_large"]) test(`E3 owner ${refusal} refusal followed by a pure 429 ceiling permits handoff`, async () => {
  setRelaySwitch("relay:owner_tools:enabled", true);
  try {
    const run = await runLoopCase({ request: ownerRequest(`owner_refusal_${refusal}`), features: ownerFeatures,
      plan: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('owner_create_grid',{body:{name:'Grid A'}})]};
        if(round===2)return {action:'call',text:'',reply_to:null,calls:[call('owner_attach_grid_chats',{grid_id:'00000000-0000-0000-0000-000000000000',body:{}})]};
        return {action:'handoff',text:'',reply_to:null,calls:[]};`,
      response: (_body, attempt) => attempt === 1 ? x1Errors[refusal]! : ownerRateLimit(), runtime: { sleep: async () => {} } });
    expect(run.completion).toMatchObject({ outcome: "declined", reason: "handoff" });
    expect(run.calls).toHaveLength(5); expect(run.rounds).toHaveLength(3);
    expect(new Set(run.calls.slice(1).map((call) => JSON.stringify(call))).size).toBe(1);
    expect(run.rounds[2].prompt).toContain("15 calls are left.");
    expect(run.rounds[2].schema.properties.action.enum).toContain("handoff");
  } finally { setRelaySwitch("relay:owner_tools:enabled", false); }
});

for (const status of ["ok", "error"] as const) test(`E3 owner admitted ${status} followed by a pure 429 ceiling keeps handoff blocked`, async () => {
  setRelaySwitch("relay:owner_tools:enabled", true);
  try {
    const run = await runLoopCase({ request: ownerRequest(`owner_admitted_${status}`), features: ownerFeatures,
      plan: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('owner_create_grid',{body:{name:'Grid A'}})]};
        if(round===2)return {action:'call',text:'',reply_to:null,calls:[call('owner_attach_grid_chats',{grid_id:'00000000-0000-0000-0000-000000000000',body:{}})]};
        return {action:'handoff',text:'',reply_to:null,calls:[]};`,
      response: (body, attempt) => attempt === 1 ? ownerResponse(body, { status }) : ownerRateLimit(), runtime: { sleep: async () => {} } });
    expect(run.completion).toMatchObject({ outcome: "failed", reason: "invalid_answer" });
    expect(run.calls).toHaveLength(5); expect(run.rounds[2].prompt).toContain("15 calls are left.");
    expect(run.rounds[2].schema.properties.action.enum).not.toContain("handoff");
  } finally { setRelaySwitch("relay:owner_tools:enabled", false); }
});

test("X4 six owner runs extend the existing X2 capture format", async () => {
  const capture: { name: string; x1: unknown; calls: unknown[]; completion: unknown }[] = [];
  const grid = "00000000-0000-0000-0000-000000000000";
  const page = "public-next-page";
  const plans: Record<string, string> = {
    reads: `if(round===1||round===3)return {action:'call',text:'',reply_to:null,calls:[call('owner_list_grid_chats',{grid_id:'${grid}',cursor:'public-query-cursor',limit:2})]};
      if(round===2){const page=JSON.parse(results.at(-1).output);return {action:'call',text:'',reply_to:null,calls:[call('owner_list_grid_chats',{grid_id:'${grid}',cursor:page.next_cursor,limit:2})]};}return reply;`,
    writes: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('owner_create_grid',{body:{name:'Grid A'}}),call('owner_list_grids',{})]};
      if(round===2)return {action:'call',text:'',reply_to:null,calls:[call('owner_create_grid',{body:{name:'Grid B'}})]};
      if(round===3)return {action:'call',text:'',reply_to:null,calls:[call('owner_attach_grid_chats',{grid_id:'${grid}',body:{owned:[101]}})]};
      if(round===4)return {action:'call',text:'',reply_to:null,calls:[call('owner_activate_clone',{bot_id:42})]};return reply;`,
    retry_ceiling: `if(round<=2)return {action:'call',text:'',reply_to:null,calls:[call('owner_create_grid',{body:{name:'Grid A'}})]};return {action:'handoff',text:'',reply_to:null,calls:[]};`,
    inner_404: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('owner_get_grid',{grid_id:'${grid}'})]};
      if(round===2)return {action:'call',text:'',reply_to:null,calls:[call('owner_list_grids',{})]};return reply;`,
    lease_lost: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('owner_list_grids',{})]}:reply;`,
    confirmation: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('owner_deactivate_clone',{bot_id:42})]}:reply;`,
  };
  setRelaySwitch("relay:owner_tools:enabled", true);
  try {
    for (const [name, plan] of Object.entries(plans)) {
      const calls: { body: WireCall; attempts: { request: WireCall; x1_sample: string; response?: unknown; status?: number; body?: unknown }[] }[] = [];
      const admitted = new Set<string>();
      const waits: number[] = [];
      const run = await runLoopCase({ request: ownerRequest(`owner_x4_${name}`), plan, features: ownerFeatures,
        runtime: { now: () => Date.parse("2026-10-10T00:00:00Z"), sleep: async (ms) => { waits.push(ms); } },
        response: (body) => {
          let entry = calls.find((call) => call.body.call_id === body.call_id);
          if (!entry) { entry = { body, attempts: [] }; calls.push(entry); }
          const attempt = entry.attempts.length + 1;
          const tool = "tool" in body ? body.tool : "owner_list_grid_chats";
          const refused = name === "retry_ceiling" || name === "writes" && tool === "owner_activate_clone" && attempt === 1;
          if (refused || name === "lease_lost") {
            const response = name === "lease_lost" ? x1Errors.lease_lost! : ownerRateLimit();
            entry.attempts.push({ request: body, x1_sample: refused ? "owner_rate_limited" : "lease_lost", ...response });
            return response;
          }
          const replayed = admitted.has(body.call_id);
          admitted.add(body.call_id);
          let result: Partial<ToolCallResult> = { tool, calls_remaining: 16 - admitted.size, replayed };
          let sample = "owner_ok";
          if (name === "reads") {
            const last = "arguments" in body && body.arguments?.cursor === page;
            const item = { chat_id: last ? 102 : 101, name: last ? "Chat B" : "Chat A", username: null,
              avatar_url: null, total_participants: 2, synced_section_count: 0 };
            result = { ...result, effect: "read", output: JSON.stringify({ items: [item], next_cursor: last ? null : page }) };
            if (!last && attempt === 1) { sample = "owner_pending"; result = { ...result, status: "pending", output: "", retry_after_s: pendingRetryAfterSeconds }; }
            else sample = last ? "owner_last_page" : "owner_first_page";
          } else if (name === "inner_404") {
            result = { ...result, effect: "read", ...(tool === "owner_get_grid" ? { status: "error", output: '{"http_status":404,"message":"Grid not found"}' } : { output: '{"items":[]}' }) };
            sample = tool === "owner_get_grid" ? "owner_inner_404" : "owner_ok";
          } else if (name === "confirmation") {
            sample = "owner_confirmation_pending";
            result = { ...result, status: "confirmation_pending", output: "", delivered: true, calls_remaining: 0,
              confirmation_id: "confirmation_owner_x4", summary: "Deactivate the named clone?", expires_at: "2026-10-10T00:10:00Z" };
          } else if (tool === "owner_attach_grid_chats") { sample = "owner_204"; result.output = ""; }
          else if (tool === "owner_create_grid") {
            const name = (body.arguments!.body as { name: string }).name;
            result.output = JSON.stringify({ grid_id: name === "Grid A" ? grid : "00000000-0000-0000-0000-000000000001", kind: "settings", name });
          }
          else if (tool === "owner_list_grids") result.output = '{"items":[]}';
          else if (tool === "owner_activate_clone") result.output = JSON.stringify({ bot_id: 42, status: "active", webhook_url: "https://hooks.example/clone" });
          const response = ownerResponse(body, result);
          entry.attempts.push({ request: body, x1_sample: sample, response: response.body });
          return response;
        } });
      if (name === "lease_lost") {
        expect(run.completion).toBeNull(); expect(run.completions).toEqual([]); expect(run.record?.outcome).toBe("lease_lost");
      } else expect(run.completion?.outcome).toBe(name === "retry_ceiling" ? "declined" : "answered");
      if (name === "reads") {
        expect(waits).toEqual([5000]);
        expect(run.calls).toHaveLength(3); expect(run.calls[1]).toEqual(run.calls[0]);
        expect(run.calls[2]).toEqual(callBody(run.request, { tool: "owner_list_grid_chats", arguments: { grid_id: grid, cursor: page, limit: 2 } }));
        expect(projectionsOf(run, 3)).toHaveLength(2); // cached repetition grows no prompt
        const outputs = calls.map((call) => (call.attempts.at(-1)!.response as ToolCallResult).output);
        expect(projectionsOf(run, 3).map((result: { output: string }) => result.output)).toEqual(outputs);
        expect(outputs.map((output) => JSON.parse(output).next_cursor)).toEqual([page, null]);
        expect(projectionsOf(run, 3).every((result: { truncated: boolean; next_cursor?: string }) => !result.truncated && result.next_cursor === undefined)).toBe(true);
      }
      if (name === "writes") {
        expect(run.calls.map((call) => "tool" in call && call.tool)).toEqual([
          "owner_list_grids", "owner_create_grid", "owner_create_grid", "owner_attach_grid_chats", "owner_activate_clone", "owner_activate_clone"]);
        expect(run.calls[4]).toEqual(run.calls[5]); expect(waits).toEqual([7000]);
        expect(projectionsOf(run, 3).at(-1).output).toBe("");
        expect(run.rounds[4].prompt).toContain("11 calls are left.");
        expect(projectionsOf(run, 4).at(-1).output).toBe((calls.at(-1)!.attempts.at(-1)!.response as ToolCallResult).output);
      }
      if (name === "retry_ceiling") {
        expect(run.calls).toHaveLength(4); expect(new Set(run.calls.map((call) => JSON.stringify(call))).size).toBe(1);
        expect(waits).toEqual([7000, 7000, 7000]); expect(run.rounds[1].prompt).toContain("16 calls are left.");
        expect(run.rounds[2].schema.properties.action.enum).toContain("handoff");
        expect(run.completion).toMatchObject({ outcome: "declined", reason: "handoff" });
      }
      if (name === "inner_404") {
        expect(run.calls).toHaveLength(2); expect(projectionsOf(run)[0]).toMatchObject({ status: "error", output: '{"http_status":404,"message":"Grid not found"}' });
      }
      if (name === "confirmation") {
        expect(run.rounds).toHaveLength(1);
        expect(run.record?.toolCalls?.[0]).toMatchObject({status: "confirmation_pending", effect: "action"});
        expect(run.completion).toMatchObject({outcome: "answered", answer: {
          text: "A confirmation for owner_deactivate_clone was posted in the chat. Its eventual outcome is not visible to me.",
        }});
      }
      // The regeneration command selects this test alone. Refuse malformed
      // R8 bodies here as well as in the committed-capture regression.
      for (const call of calls) for (const attempt of call.attempts) {
        if (attempt.response) assertOwnerCaptureResponse(attempt.response);
      }
      capture.push({ name, x1: { amendment_revision: "03de6455", amendment_sha256: "0a0e746a0868d7e5c81be9bdd12219205506f4cee082bb0126e2e82c89af050e",
        claim: "claimed_tools_owner_tools.json", claim_source: "local I10 owner index over unchanged X1 2b claim", index: "owner-tools-index.json" }, calls,
        completion: run.completion ? { ...run.completion, duration_ms: 0 } : null });
    }
    const [reads, ...actions] = capture;
    const output = JSON.stringify({ x1: reads!.x1, claim_body: { wait_s: 25, ...relayClaimCapabilities({ features: ownerFeatures }),
      slots: [{ target_id: ownerRequest().target_id, free: 1 }] }, calls: reads!.calls, completion: reads!.completion, actions }, null, 2) + "\n";
    const file = path.join(import.meta.dir, "../../../evidence/external-relay/install_tool_loop_owner.json");
    if (process.env.LLV_RELAY_WIRE_OUTPUT_OWNER) fs.writeFileSync(process.env.LLV_RELAY_WIRE_OUTPUT_OWNER, output);
    else expect(output).toBe(deadlineNegotiatedCapture(fs.readFileSync(file, "utf8")));
  } finally { setRelaySwitch("relay:owner_tools:enabled", false); }
});
const actionResponse = (sample: string, body: WireCall) => ({ body: {
  ...x1Results[sample]!, call_id: body.call_id, tool: "tool" in body ? body.tool : x1Results[sample]!.tool,
} });

for (const [label, wireCode, code, message, audience] of [
  ["balance", "insufficient_balance", "insufficient_balance", "Insufficient balance.", undefined],
  ["unknown", "unlisted service detail", "unrecognized_service_code", "The action failed.", undefined],
  ["withheld", "insufficient_balance", "insufficient_balance", "Insufficient balance.", "owner"],
] as const) test(`an image action error keeps a safe diagnostic through the runner (${label})`, async () => {
  const request = x1Request("actions_admin");
  request.request_id = `image_error_${label}`;
  request.input.request_text = "Generate a quiet forest.";
  const withheld = audience === "owner";
  const serviceOutput = "Private service detail: " + wireCode;
  const run = await runLoopCase({ request, runtime: { now: () => 0 },
    plan: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('generate_image',{prompt:'A quiet forest'})]};
      return {...reply,text:results[0]?.code==='insufficient_balance'?'There is not enough balance to generate the image.':'The image could not be generated.'};`,
    response: (body) => ({ body: { ...actionResponse("action_error", body).body, code: wireCode, output: serviceOutput, audience } }),
  });
  expect(run.calls).toHaveLength(1);
  const projections = projectionsOf(run);
  expect(projections).toHaveLength(1);
  expect(projections[0]).toMatchObject({ effect: "action", status: "error", output: withheld ? "" : message });
  if (withheld) expect(projections[0]).not.toHaveProperty("code");
  else expect(projections[0].code).toBe(code);
  expect(run.record?.toolCalls).toEqual([expect.objectContaining({
    tool: "generate_image", effect: "action", status: "error", code, message, local: false, withheld,
  })]);
  expect(run.rounds[1].prompt).not.toContain(serviceOutput);
  expect(JSON.stringify(run.record)).not.toContain(serviceOutput);
  expect(run.completion).toMatchObject({ outcome: "answered", answer: { text: !withheld && code === "insufficient_balance"
    ? "There is not enough balance to generate the image." : "The image could not be generated." } });
});

for (const status of ["ok", "error"] as const) test(`late generic action ${status} reaches the next runner round`, async () => {
  const request = x1Request("actions_admin");
  request.request_id = `generic_receipt_${status}`;
  request.input.request_text = "React to the requested message";
  const run = await runLoopCase({request, runtime: {now: () => 0},
    plan: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('react_to_message',{})]};
      return {...reply,text:results[0].status==='ok'?'Action applied.':'Action not applied.'};`,
    response: (body, attempt) => ({body: {...actionResponse("action_ok", body).body,
      status: attempt === 1 ? "outcome_unknown" : status, calls_remaining: 0, replayed: attempt > 1,
      output: attempt === 1 ? "" : "Generic summary."}}),
  });
  expect(run.calls).toHaveLength(2);
  expect(run.calls[1]).toEqual(run.calls[0]);
  expect(projectionsOf(run)[0]).toMatchObject({status, output: "Generic summary.", effect: "action"});
  expect(run.record?.toolCalls?.[0]).toMatchObject({status, replayed: true});
  expect(run.completion).toMatchObject({outcome: "answered", answer: {text: status === "ok" ? "Action applied." : "Action not applied."}});
});

test("fresh member retry after definite not done applies once under its new identity", async () => {
  const posts: { route: string; body: WireCall }[] = [];
  const receipts = new Map<string, "error" | "ok">();
  let effects = 0;
  const server = await startTestRelay((req, raw) => {
    if (req.url?.endsWith("/complete")) return { body: { status: "accepted", duplicate: false } };
    if (!req.url?.endsWith("/tool-calls")) return { body: { status: "ok" } };
    const body = raw as WireCall;
    posts.push({ route: req.url, body });
    const key = `${req.url}/${body.call_id}`;
    if (!receipts.has(key)) {
      // A terminal no-effect receipt fences this action. A later message
      // creates a separate action, whose effect and receipt settle together.
      const status = req.url.includes("/member_original/") ? "error" : "ok";
      receipts.set(key, status);
      if (status === "ok") effects++;
    }
    return { body: { ...actionResponse("action_ok", body).body, status: receipts.get(key), calls_remaining: 0 } };
  });
  const first = x1Request("actions_admin");
  first.request_id = "member_original";
  first.input.request_text = "Create the requested sample rule";
  const second = structuredClone(first);
  second.request_id = "member_retry";
  second.lease_id = "b".repeat(64);
  second.input.respond_to = "member_retry_message";
  second.input.request_text = "Retry the same sample rule update";
  second.input.conversation.push({ ...structuredClone(first.input.conversation[0]!), id: second.input.respond_to,
    text: second.input.request_text, sent_at: "2026-10-06T12:01:00Z" });
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.id = first.target_id;
  const command = loopStub(actionPlan("request_trigger_rule_update"), path.join(root, "member-retry-seen"));
  try {
    expect(await runClaimedRequest(paired, first, undefined, { command, sleep: async () => {} }))
      .toMatchObject({ outcome: "answered", answer: { text: "Not done: trigger rule update." } });
    expect(effects).toBe(0);
    expect([...receipts.values()]).toEqual(["error"]);
    expect(await runClaimedRequest(paired, second, undefined, { command, sleep: async () => {} }))
      .toMatchObject({ outcome: "answered", answer: { text: "Done: trigger rule update." } });
    expect(readAnswerRecord(paired.id, first.target_id, first.request_id)?.toolCalls?.[0]?.outcome).toBe("not_done");
    expect(readAnswerRecord(paired.id, second.target_id, second.request_id)?.toolCalls?.[0]?.outcome).toBe("done");
    const ledger = JSON.parse(fs.readFileSync(externalRelayFile("requests"), "utf8"));
    expect(ledger.claims.filter((row: { terminalAt?: number }) => row.terminalAt !== undefined)).toHaveLength(2);
    expect(effects).toBe(1);
    expect(posts).toHaveLength(2);
    expect([...receipts.values()]).toEqual(["error", "ok"]);
    expect(posts[0]!.route).toContain(`/requests/${first.request_id}/tool-calls`);
    expect(posts[1]!.route).toContain(`/requests/${second.request_id}/tool-calls`);
    expect(posts[1]!.body.call_id).not.toBe(posts[0]!.body.call_id);
    expect(posts[0]!.body.lease_id).toBe(first.lease_id);
    expect(posts[1]!.body.lease_id).toBe(second.lease_id);
    expect("arguments" in posts[1]!.body && posts[1]!.body.arguments)
      .toEqual("arguments" in posts[0]!.body && posts[0]!.body.arguments);
    // Redelivery recovers each request's own terminal answer without
    // dispatching another action, including the earlier no-effect action.
    for (const [request, text] of [[first, "Not done: trigger rule update."], [second, "Done: trigger rule update."]] as const) {
      expect(await runClaimedRequest(paired, request, undefined, { command, sleep: async () => {} }))
        .toMatchObject({ outcome: "answered", answer: { text } });
      expect(posts).toHaveLength(2);
      expect(effects).toBe(1);
    }
  } finally { await server.close(); }
});

test("a member action with an unreadable outcome answers verification failed and never not done", async () => {
  const posts: WireCall[] = [];
  let effects = 0;
  const server = await startTestRelay((req, raw) => {
    if (req.url?.endsWith("/complete")) return { body: { status: "accepted", duplicate: false } };
    if (!req.url?.endsWith("/tool-calls")) return { body: { status: "ok" } };
    const body = raw as WireCall;
    posts.push(body);
    if (posts.length === 1) {
      effects++;
      return { drop: true };
    }
    return { status: 401, body: { error: { code: "unauthorized" } } };
  });
  const request = x1Request("actions_admin");
  request.request_id = "member_unresolved";
  request.input.request_text = "Create the requested sample rule";
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.id = request.target_id;
  const command = loopStub(actionPlan("request_trigger_rule_update"), path.join(root, "member-unresolved-seen"));
  try {
    const completion = await runClaimedRequest(paired, request, undefined, { command, sleep: async () => {} });
    expect(completion).toMatchObject({ outcome: "answered", answer: {
      text: "Verification failed for trigger rule update: the saved action outcome could not be read. The outcome remains unknown.",
    } });
    expect(JSON.stringify(completion)).not.toContain("Not done");
    expect(readAnswerRecord(paired.id, request.target_id, request.request_id)?.toolCalls?.[0]?.outcome).toBe("verification_failed");
    expect(effects).toBe(1);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    const ledger = JSON.parse(fs.readFileSync(externalRelayFile("requests"), "utf8"));
    expect(ledger.claims.filter((row: { terminalAt?: number }) => row.terminalAt !== undefined)).toHaveLength(1);
  } finally { await server.close(); }
});

for (const initial of ["lost", "outcome_unknown"])
for (const settled of ["ok", "error", "denied"] as const)
  test(`trigger ${initial} then ${settled} delivers its established outcome without another agent round`, async () => {
    const request = x1Request("actions_admin");
    request.request_id = `trigger_${initial}_${settled}`;
    request.input.request_text = "Create the requested sample rule";
    const run = await runLoopCase({ request,
      plan: actionPlan("request_trigger_rule_update", `{...reply,text:'The action may have happened.'}`),
      response: (body, attempt) => attempt === 1 ? initial === "lost" ? { drop: true }
        : { body: { ...actionResponse("action_ok", body).body, status: "outcome_unknown", calls_remaining: 0 } }
        : { body: { ...actionResponse("action_ok", body).body, status: settled, replayed: true, calls_remaining: 0,
          ...(settled === "denied" ? { code: "too_many_calls" } : {}) } } });
    const outcome = settled === "ok" ? "done" : settled === "error" ? "not_done" : "verification_failed";
    expect(run.completion).toMatchObject({ outcome: "answered", answer: { action: "reply",
      text: settled === "ok" ? "Done: trigger rule update." : settled === "error" ? "Not done: trigger rule update."
        : "Verification failed for trigger rule update: the saved action outcome could not be read. The outcome remains unknown." } });
    expect(run.rounds).toHaveLength(1);
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]).toEqual(run.calls[0]);
    expect(run.record?.toolCalls?.[0]).toMatchObject({ outcome });
    expect(run.completions).toHaveLength(1);
  });

// The service can post its own result for an action and say so with
// `delivered: true`. A done outcome it announced gets no second confirmation;
// every other outcome still reaches the chat from the install.
for (const [status, delivered] of [["ok", true], ["ok", false], ["error", false], ["error", true]] as const)
  test(`trigger ${status} ${delivered ? "announced by the service" : "without a service announcement"} confirms in the chat once`, async () => {
    const request = x1Request("actions_admin");
    request.request_id = `trigger_announced_${status}_${delivered}`;
    request.input.request_text = "Створи правило тригера";
    const run = await runLoopCase({ request,
      plan: actionPlan("request_trigger_rule_update", `{...reply,text:'A second confirmation.'}`),
      response: body => ({ body: { ...actionResponse("action_ok", body).body, status, delivered, calls_remaining: 0 } }) });
    const announced = status === "ok" && delivered;
    expect(run.completion).toMatchObject({ outcome: "answered", answer: announced
      ? { action: "ignore", text: "", reply_to: null }
      : { action: "reply", text: status === "ok" ? "Виконано: оновлення правила тригера." : "Не виконано: оновлення правила тригера." } });
    expect(run.rounds).toHaveLength(1);
    expect(run.calls).toHaveLength(1);
    expect(run.completions).toHaveLength(1);
    const row = run.record?.toolCalls?.[0];
    expect(row).toMatchObject({ outcome: status === "ok" ? "done" : "not_done", effect: "action" });
    expect(row?.delivered).toBe(delivered ? true : undefined);
    expect(run.record?.answer).toMatchObject({ action: announced ? "ignore" : "reply" });
  });

test("a post-execution switch-off denial prevents a changed-reason ban after switch-on", async () => {
  let actionsEnabled = true;
  const executed = new Set<string>();
  const run = await runLoopCase({ role: "actions_admin",
    plan: `return round<=2?{action:'call',text:'',reply_to:null,calls:[call('ban_participant',{
      target_message_id:'m_b40b71a0a9d43622ee0e2e6a',reason:round===1?'Spam':'Repeated spam'})]}:reply;`,
    response: (body) => {
      expect(actionsEnabled).toBe(true);
      executed.add(body.call_id);
      actionsEnabled = false;
      // Exact output of Celestia's withhold_action_result at dcc35137,
      // apps/backend/application/usecase/clones/relay_tool_call.py:115.
      const withheld = { call_id: body.call_id, tool: "ban_participant", status: "denied", output: "",
        truncated: false, effect: "action", delivered: false, replayed: false, calls_remaining: 15, code: "not_permitted" };
      actionsEnabled = true;
      return { body: withheld };
    } });
  expect(executed.size).toBe(1);
  expect(run.calls).toHaveLength(1);
  expect(projectionsOf(run)[0]).toMatchObject({ status: "denied", code: "not_permitted", effect: "action" });
  expect(run.rounds[1].schema).toEqual(answerSchema);
  // Even a model that ignores the final schema cannot issue another ban or hand off.
  expect(run.completion).toMatchObject({ outcome: "failed", reason: "invalid_answer" });
  expect(run.completions).toHaveLength(1);
});

for (const choice of ["reply", "call", "handoff", "ignore"])
  test(`an exhausted unavailable replay preserves the completed ban's uncertainty with ${choice}`, async () => {
    const executed = new Set<string>();
    const run = await runLoopCase({ role: "actions_admin",
      plan: `if(round===1||'${choice}'==='call'&&!final)return {action:'call',text:'',reply_to:null,calls:[call('ban_participant',{
        target_message_id:'m_b40b71a0a9d43622ee0e2e6a',reason:round===1?'Spam':'Repeated spam'})]};
        if('${choice}'==='call')return {action:'call',text:'',reply_to:null,calls:[call('ban_participant',{reason:'Repeated spam'})]};
        return '${choice}'==='reply'?{...reply,text:'The ban may have happened; I will not repeat it.'}:{action:'${choice}',text:'',reply_to:null};`,
      response: (body) => {
        if (!executed.has(body.call_id)) {
          executed.add(body.call_id);
          return { drop: true }; // Ban finished, but its first HTTP result was lost.
        }
        // Celestia reauthorizes a saved ok result before replaying it. The
        // pinned dispatcher returns this denial when that check is unavailable.
        return { body: { call_id: body.call_id, tool: "ban_participant", status: "denied", output: "",
          truncated: false, effect: "action", delivered: false, replayed: true, calls_remaining: 15,
          code: "unavailable", retry_after_s: 1 } };
      } });
    expect(executed.size).toBe(1);
    expect(run.calls).toHaveLength(4);
    expect(new Set(run.calls.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(projectionsOf(run)[0]).toMatchObject({ status: "denied", code: "unavailable", effect: "action", execution_unknown: true });
    expect(run.rounds[1].schema).toEqual(replyAnswerSchema);
    expect(run.rounds).toHaveLength(2);
    expect(run.record!.toolCalls![0]).toMatchObject({ status: "denied", code: "unavailable", replayed: true, local: false });
    expect(run.completion).toMatchObject(choice === "reply" ? { outcome: "answered" } : { outcome: "failed", reason: "invalid_answer" });
    expect(run.completions).toHaveLength(1);
  });

for (const sample of ["action_ok", "action_error", "action_denied", "confirmation_pending", "outcome_unknown", "action_replayed", "action_delivered"])
  test(`X1 ${sample} crosses the real action loop`, async () => {
    const wire = x1Results[sample]!;
    const run = await runLoopCase({ role: "actions_admin", plan: actionPlan(wire.tool),
      runtime: { now: () => Date.parse("2026-01-01T00:00:00Z") }, response: (body) => actionResponse(sample, body) });
    expect(run.calls).toHaveLength(sample === "outcome_unknown" ? 4 : 1);
    expect(run.completion).toMatchObject({ outcome: "answered" });
    expect(run.record!.toolCalls![0]).toMatchObject({ effect: "action", local: false });
    for (const field of ["output", "summary", "confirmation_id", "arguments", "call_id", "lease_id", "credential"])
      expect(run.record!.toolCalls![0]).not.toHaveProperty(field);
    if (sample === "confirmation_pending" || sample === "outcome_unknown") {
      expect(run.rounds).toHaveLength(1);
      expect(run.record?.toolCalls?.[0]).toMatchObject({status: wire.status, effect: "action", local: false});
      expect(run.completion).toMatchObject({answer: {text: sample === "confirmation_pending"
        ? `A confirmation for ${wire.tool} was posted in the chat. Its eventual outcome is not visible to me.`
        : `The outcome of ${wire.tool} remains unknown.`}});
      return;
    }
    expect(projectionsOf(run)[0]).toMatchObject({ status: wire.status, effect: "action", output: wire.output });
    const schema = run.rounds[1].schema;
    expect(schema.properties.action.enum).not.toContain("handoff");
    if (wire.delivered || wire.status === "denied") expect(schema).toEqual(answerSchema);
    else expect(schema.properties.action.enum).toContain("call");
    if (wire.delivered) expect(projectionsOf(run)[0].delivered).toBe(true);
  });

for (const choice of ["ignore", "handoff"])
  test(`an unknown receipt reports uncertainty before a model can choose ${choice}`, async () => {
    const request = x1Request("actions_admin");
    request.request_id = `unknown_receipt_${choice}`;
    request.input.request_text = "Generate the requested video";
    const run = await runLoopCase({ request, plan: actionPlan("generate_video", `{action:'${choice}',text:'',reply_to:null}`),
      response: (body) => actionResponse("outcome_unknown", body) });
    expect(run.completion).toMatchObject({ outcome: "answered", answer: {text: "The outcome of generate_video remains unknown."} });
    expect(run.completions).toHaveLength(1);
    expect(run.rounds).toHaveLength(1);
    expect(run.calls).toHaveLength(4);
    expect(new Set(run.calls.map(body => JSON.stringify(body))).size).toBe(1);
  });

test("handoff_after_action completion is resent as failed/invalid_answer", async () => {
  const run = await runLoopCase({ plan: `return {action:'handoff',text:'',reply_to:null,calls:[]};`,
    completeResponse: (_body, attempt) => attempt === 1 ? x1Errors.handoff_after_action! : { body: { status: "ok" } } });
  expect(run.completions).toHaveLength(2);
  expect(run.completions[0]).toMatchObject({ outcome: "declined", reason: "handoff" });
  expect(run.completion).toMatchObject({ outcome: "failed", reason: "invalid_answer" });
  expect(run.record?.delivery).toBe("accepted");
});

test("action repeats in one round and later rounds join one execution", async () => {
  const run = await runLoopCase({ role: "actions_admin",
    plan: `return round<=2?{action:'call',text:'',reply_to:null,calls:[call('react_to_message',{}),call('react_to_message',{})]}:reply;`,
    response: (body) => actionResponse("action_ok", body) });
  expect(run.calls).toHaveLength(1);
  expect(projectionsOf(run, 2)).toHaveLength(1);
  expect(run.record!.toolCalls).toHaveLength(4);
});

test("a second action is local and can be requested after the first result", async () => {
  const run = await runLoopCase({ role: "actions_admin", plan: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('react_to_message',{}),call('ban_participant',{})]};
    if(round===2)return {action:'call',text:'',reply_to:null,calls:[call('ban_participant',{})]};return reply;`,
    response: (body) => actionResponse("action_ok", body) });
  expect(run.calls.map((body) => "tool" in body && body.tool)).toEqual(["react_to_message", "ban_participant"]);
  expect(run.record!.toolCalls![1]).toMatchObject({ local: true, code: "too_many_calls", effect: "action" });
});

test("reads settle before an action even when the model lists the action first", async () => {
  let settledReads = 0;
  const run = await runLoopCase({ role: "actions_admin", plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('react_to_message',{}),call('search_docs',{query:'a'}),call('search_docs',{query:'b'})]}:reply;`,
    response: async (body) => {
      if ("tool" in body && body.tool === "search_docs") {
        await Bun.sleep(20); settledReads++; return { body: { ...x1Results.ok, call_id: body.call_id } };
      }
      expect(settledReads).toBe(2); return actionResponse("action_ok", body);
    } });
  expect(run.calls.map((body) => "tool" in body && body.tool)).toEqual(["search_docs", "search_docs", "react_to_message"]);
  expect(projectionsOf(run).map((p: { tool: string }) => p.tool)).toEqual(["react_to_message", "search_docs", "search_docs"]);
});

for (const failure of ["transport", "malformed", "503_then_400", "call_conflict", "pending_deadline", "ambiguous_429", "ambiguous_413", "pending_then_400", "malformed_then_400", "five_xx", "oversized_response", "wrong_tool"])
  test(`${failure} cannot prove an action fate and ends calling`, async () => {
    let clock = 0;
    const run = await runLoopCase({ role: "actions_admin", plan: actionPlan("react_to_message"),
      runtime: { now: () => clock, sleep: async (ms) => { clock += ms; } },
      response: (body, attempt) => {
        if (failure === "pending_deadline") return actionResponse("action_pending", body);
        if (failure === "call_conflict") return x1Errors.call_conflict!;
        if (failure === "malformed") return { body: { ...x1Results.action_ok, call_id: "wrong" } };
        if (failure === "transport") return { drop: true };
        if (failure === "five_xx") return { status: 503 };
        if (failure === "oversized_response") return { body: { ...x1Results.action_ok, call_id: body.call_id, output: "x".repeat(65537) } };
        if (failure === "wrong_tool") return { body: { ...x1Results.action_ok, call_id: body.call_id, tool: "generate_image" } };
        if (failure === "pending_then_400") return attempt === 1 ? actionResponse("action_pending", body) : { status: 400 };
        if (failure === "malformed_then_400") return attempt === 1 ? { body: "malformed" } : { status: 400 };
        return attempt === 1 ? { status: 503 } : { status: failure === "503_then_400" ? 400 : failure === "ambiguous_413" ? 413 : 429, body: { error: { code: "refused" } } };
      } });
    expect(run.completion).toMatchObject({ outcome: "answered" });
    expect(projectionsOf(run)[0]).toMatchObject({ status: "outcome_unknown", effect: "action" });
    expect(run.rounds[1].schema).toEqual(replyAnswerSchema);
    expect(new Set(run.calls.map((call) => JSON.stringify(call))).size).toBe(1);
    expect(run.record!.toolCalls![0]).toMatchObject({ status: "outcome_unknown", local: true, effect: "action" });
    if (["transport", "malformed"].includes(failure)) expect(run.calls).toHaveLength(4);
    if (failure === "pending_deadline") expect(clock).toBe(330000);
  });

for (const unresolved of [302, 408, 418, 409])
  for (const refusal of [400, 401, 413, 426, 429])
    test(`an unresolved ${unresolved} then ${refusal} prevents a changed-reason ban`, async () => {
      const executed = new Set<string>();
      const run = await runLoopCase({ role: "actions_admin",
        plan: `if(final)return reply;return round<=2?{action:'call',text:'',reply_to:null,calls:[call('ban_participant',{
          target_message_id:'m_b40b71a0a9d43622ee0e2e6a',reason:round===1?'Spam':'Repeated spam'})]}:reply;`,
        response: (body, attempt) => {
          if (attempt === 1) {
            executed.add(body.call_id);
            return { status: unresolved, body: { error: { code: "unexpected_response" } } };
          }
          if (body.call_id === [...executed][0]) return { status: refusal, body: { error: { code: "refused" } } };
          executed.add(body.call_id);
          return actionResponse("action_ok", body);
        } });
      expect(executed.size).toBe(1);
      expect(run.calls).toHaveLength(refusal === 429 ? 4 : 2);
      expect(new Set(run.calls.map((body) => JSON.stringify(body))).size).toBe(1);
      expect(projectionsOf(run)[0]).toMatchObject({ status: "outcome_unknown", effect: "action" });
      expect(run.rounds[1].schema).toEqual(replyAnswerSchema);
      expect(run.rounds).toHaveLength(2);
      expect(run.record!.toolCalls![0]).toMatchObject({ status: "outcome_unknown", local: true });
      expect(run.completion).toMatchObject({ outcome: "answered" });
    });

for (const status of [400, 413, 429, 401, 426])
  test(`pre-admission ${status} alone remains an action error`, async () => {
    const run = await runLoopCase({ role: "actions_admin", plan: actionPlan("react_to_message"),
      response: () => ({ status, body: { error: { code: "refused" } } }) });
    expect(projectionsOf(run)[0]).toMatchObject({ status: "error", effect: "action" });
    expect(run.rounds[1].schema.properties.action.enum).not.toContain("handoff");
    if ([401, 426].includes(status)) expect(run.rounds[1].schema).toEqual(answerSchema);
  });

for (const rejection of ["unauthorized", "unsupported_version"])
  for (const first of ["pending", "transport", "503"])
    test(`an action's ${first} then ${rejection} preserves uncertainty and rejects ignore`, async () => {
      const run = await runLoopCase({ role: "actions_admin",
        plan: actionPlan("react_to_message", `{action:'ignore',text:'',reply_to:null}`),
        response: (body, attempt) => attempt > 1 ? x1Errors[rejection]!
          : first === "pending" ? actionResponse("action_pending", body)
          : first === "transport" ? { drop: true } : { status: 503 } });
      expect(run.calls).toHaveLength(2);
      expect(run.calls[0]).toEqual(run.calls[1]);
      expect(projectionsOf(run)[0]).toMatchObject({ status: "outcome_unknown", effect: "action" });
      expect(run.record!.toolCalls![0]).toMatchObject({ status: "outcome_unknown", local: true });
      expect(run.rounds[1].schema).toEqual(replyAnswerSchema);
      expect(run.completion).toMatchObject({ outcome: "failed", reason: "invalid_answer" });
      expect(run.completions).toHaveLength(1);
    });

for (const status of ["ok", "error"])
  for (const pendingRemaining of [15, 0])
    test(`a replayed action ${status} with stale zero preserves the fresh ${pendingRemaining} budget`, async () => {
      const run = await runLoopCase({ role: "actions_admin",
        plan: `if(final)return reply;return round<=2?{action:'call',text:'',reply_to:null,calls:[call(round===1?'generate_voice':'react_to_message',{})]}:reply;`,
        response: (body, attempt) => ({ body: {
          ...actionResponse(attempt === 1 ? "action_pending" : "action_error", body).body,
          status: attempt === 1 ? "pending" : status, delivered: false,
          calls_remaining: attempt === 1 ? pendingRemaining : 0, replayed: attempt > 1,
        } }) });
      expect(run.calls).toHaveLength(pendingRemaining === 0 ? 2 : 3);
      expect(run.calls[0]).toEqual(run.calls[1]);
      expect(projectionsOf(run)[0]).toMatchObject({ status, effect: "action" });
      expect(run.rounds).toHaveLength(pendingRemaining === 0 ? 2 : 3);
      if (pendingRemaining === 0) expect(run.rounds[1].schema).toEqual(answerSchema);
      else expect(run.calls[2]?.tool).toBe("react_to_message");
      expect(run.completion).toMatchObject({ outcome: "answered" });
    });

test("a positive historical action replay keeps the fresh remaining-call budget", async () => {
  const run = await runLoopCase({ role: "actions_admin",
    plan: `return round<=2?{action:'call',text:'',reply_to:null,calls:[call('react_to_message',{message_id:String(round)})]}:reply;`,
    response: (body, attempt) => ({ body: { ...actionResponse("action_ok", body).body,
      calls_remaining: attempt === 1 ? 2 : 15, replayed: attempt === 2 } }) });
  expect(run.calls).toHaveLength(2);
  expect(run.rounds[2].prompt).toContain("2 calls are left.");
  expect(run.rounds[2].schema.properties.action.enum).toContain("call");
  expect(run.completion).toMatchObject({ outcome: "answered" });
});

test("C6 action identity survives a new lease with one execution", async () => {
  const request = { ...x1Request("actions_admin"), request_id: "rq_reclaim_action" };
  let first: WireCall | undefined;
  let executions = 0;
  const lost = await runLoopCase({ request, plan: actionPlan("generate_image"), response: (body) => {
    first = body; executions++; return x1Errors.lease_lost!;
  } });
  expect(lost.completion).toBeNull(); expect(lost.completions).toEqual([]); expect(lost.calls).toHaveLength(1);
  const reclaimed = await runLoopCase({ request: { ...request, lease_id: "b".repeat(64) }, plan: actionPlan("generate_image"), response: (body) => {
    expect(body.call_id).toBe(first!.call_id);
    if (body.call_id !== first!.call_id) executions++;
    return actionResponse("action_replayed", body);
  } });
  expect(reclaimed.completion).toMatchObject({ outcome: "answered" }); expect(executions).toBe(1);
});

test("an action cannot hand off after a denial or after a terminal result", async () => {
  for (const sample of ["action_denied", "action_delivered"]) {
    const run = await runLoopCase({ role: "actions_admin", plan: actionPlan(x1Results[sample]!.tool, `{action:'handoff',text:'',reply_to:null,calls:[]}`),
      response: (body) => actionResponse(sample, body) });
    expect(run.completion).toMatchObject({ outcome: "failed", reason: "invalid_answer" });
    expect(run.completions).toHaveLength(1);
  }
});

test("an expired confirmation receipt reports an unobservable outcome without polling", async () => {
  const wire = x1Results.confirmation_pending!;
  const run = await runLoopCase({ role: "actions_admin", plan: actionPlan(wire.tool),
    runtime: { now: () => Date.parse(wire.expires_at!) + 1000 }, response: (body) => actionResponse("confirmation_pending", body) });
  expect(run.rounds).toHaveLength(1);
  expect(run.completion).toMatchObject({outcome: "answered", answer: {
    text: `A confirmation for ${wire.tool} was posted in the chat. Its eventual outcome is not visible to me.`,
  }});
  expect(run.calls).toHaveLength(1);
});

test("member flags remove admin actions from the prompt, schema and wire", async () => {
  const request = x1Request("actions_admin"); request.input.requester = x1Request("member").input.requester;
  const run = await runLoopCase({ request, plan: actionPlan("ban_participant") });
  expect(run.rounds[0].schema.properties.calls.items.properties.tool.enum).not.toContain("ban_participant");
  const tools = JSON.parse(run.rounds[0].prompt.match(/<tools>\n([^]*?)\n<\/tools>/)[1]);
  expect(tools.some((tool: { name: string }) => tool.name === "ban_participant")).toBe(false);
  expect(run.calls).toEqual([]);
  expect(run.record!.toolCalls![0]).toMatchObject({ code: "not_permitted", local: true });
});

test("action progress hides restricted tool names and shows unrestricted actions", async () => {
  for (const tool of ["ban_participant", "react_to_message"]) {
    const request = x1Request("actions_admin"); request.answer.progress = "notes"; request.liveness.heartbeat_interval_s = 2;
    const run = await runLoopCase({ request, plan: actionPlan(tool),
      runtime: { sleep: async (ms) => { await Bun.sleep(ms); } }, response: (body, attempt) => actionResponse(attempt === 1 ? "action_pending" : "action_ok", body) });
    // Real heartbeats carry only the loop's permitted progress labels.
    const activity = JSON.stringify(run.heartbeats);
    expect(activity).not.toContain("ban_participant");
    if (tool === "react_to_message") expect(activity).toContain("react_to_message");
  }
}, 20_000);


test("heartbeat lease loss between reads and an action prevents the action and completion", async () => {
  const request = x1Request("actions_admin"); request.liveness.heartbeat_interval_s = 2;
  const run = await runLoopCase({ request,
    plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('react_to_message',{}),call('search_docs',{query:'meetup'})]}:reply;`,
    response: async (body) => { await Bun.sleep(2400); return { body: { ...x1Results.ok, call_id: body.call_id } }; },
    heartbeatResponse: (seq) => seq === 1 ? { body: { status: "ok" } } : x1Errors.lease_lost! });
  expect(run.calls).toHaveLength(1); expect(run.calls[0]).toHaveProperty("tool", "search_docs");
  expect(run.events).toContain("beat:2"); expect(run.completion).toBeNull(); expect(run.completions).toEqual([]);
}, 10_000);

for (const reverseReadArrival of [false, true])
test(`X2 actions are generated by the real runner using the service fixtures (${reverseReadArrival ? "reversed" : "normal"} arrivals)`, async () => {
  const runs: unknown[] = [];
  const plans = [
    { name: "action_and_confirmation", plan: `if(round===1)return {action:'call',text:'',reply_to:null,calls:[call('search_chat_messages',{query:'spam'}),call('search_docs',{query:'meetup'}),call('react_to_message',{emoji:'👍',message_id:'m_b40b71a0a9d43622ee0e2e6a'})]};
      if(round===2)return {action:'call',text:'',reply_to:null,calls:[call('request_kick_participant',{reason:'Repeated spam',target_message_id:'m_b40b71a0a9d43622ee0e2e6a'})]};
      return {...reply,text:'Removal is waiting for confirmation in the chat.',reply_to:null};` },
    { name: "delivered_generation", plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('generate_image',{prompt:'A quiet forest'})]}:{action:'ignore',text:'',reply_to:null};` },
    { name: "outcome_unknown", plan: `return round===1?{action:'call',text:'',reply_to:null,calls:[call('generate_video',{prompt:'A quiet forest at dawn'})]}:{...reply,text:'The video may have been sent; I will not try again.',reply_to:null};` },
  ];
  for (const { name, plan } of plans) {
    const request = x1Request("actions_admin");
    const tools = name === "action_and_confirmation"
      ? ["search_chat_messages", "search_docs", "react_to_message", "request_kick_participant"]
      : [name === "delivered_generation" ? "generate_image" : "generate_video"];
    // Admission slots and budgets follow model order, independently of HTTP arrival.
    const calls: { round: number; attempts: { request: WireCall; x1_sample: string; response: ToolCallResult }[] }[] =
      tools.map((tool) => ({ round: tool === "request_kick_participant" ? 2 : 1, attempts: [] }));
    const stored = new Map<string, ToolCallResult>();
    const executions = new Map<string, number>();
    let admitReads!: () => void;
    const readsAdmitted = new Promise<void>((resolve) => { admitReads = resolve; });
    const run = await runLoopCase({ request, plan, reverseReadArrival: reverseReadArrival && name === "action_and_confirmation",
      runtime: { now: () => Date.parse("2026-10-07T12:00:00Z") },
      response: async (body) => {
        if (!("tool" in body) || !body.tool) throw new Error("X2 action has no tool");
        const index = tools.indexOf(body.tool);
        expect(index).toBeGreaterThanOrEqual(0);
        const first = !stored.has(body.call_id);
        const sample = body.tool === "search_chat_messages" ? "admin" : body.tool === "search_docs" ? "ok"
          : body.tool === "react_to_message" ? "action_ok"
          : body.tool === "request_kick_participant" ? "confirmation_pending" : body.tool === "generate_video" ? "outcome_unknown"
          : first ? "action_pending" : "action_delivered";
        if (first) {
          executions.set(body.call_id, (executions.get(body.call_id) ?? 0) + 1);
          const terminal = body.tool === "generate_image" ? x1Results.action_delivered! : x1Results[sample]!;
          stored.set(body.call_id, { ...terminal, call_id: body.call_id,
            calls_remaining: terminal.calls_remaining === 0 ? 0 : 15 - index });
        }
        if (name === "action_and_confirmation" && index < 2) {
          if (stored.size >= 2) admitReads();
          await readsAdmitted;
        }
        const response = first
          ? { ...x1Results[sample]!, call_id: body.call_id, calls_remaining: x1Results[sample]!.calls_remaining === 0 ? 0 : 15 - index, replayed: false }
          : { ...stored.get(body.call_id)!, replayed: true };
        expect(response.tool).toBe(body.tool!);
        calls[index]!.attempts.push({ request: body, x1_sample: sample, response });
        return { body: response };
      } });
    expect([...executions.values()].every((count) => count === 1)).toBe(true);
    expect(run.completion?.outcome).toBe("answered");
    if (run.completion?.outcome !== "answered") throw new Error("X2 action did not answer");
    expect(run.completion.duration_ms).toBeGreaterThanOrEqual(0);
    if (name === "action_and_confirmation") {
      expect(run.calls.map((call) => "tool" in call && call.tool)).toEqual(reverseReadArrival
        ? ["search_docs", "search_chat_messages", "react_to_message", "request_kick_participant"]
        : ["search_chat_messages", "search_docs", "react_to_message", "request_kick_participant"]);
      expect(run.rounds).toHaveLength(2);
    } else expect(run.rounds).toHaveLength(name === "outcome_unknown" ? 1 : 2);
    if (name === "delivered_generation") {
      expect(run.calls[0]).toEqual(run.calls[1]);
      expect(calls[0]!.attempts[0]!.response).toMatchObject({ status: "pending", replayed: false });
      expect(calls[0]!.attempts[1]!.response).toMatchObject({ status: "ok", delivered: true, replayed: true });
      expect(executions.get(run.calls[0]!.call_id)).toBe(1);
    }
    runs.push({ name, x1: { claim: "claimed_tools_actions_admin.json", claim_sha256: createHash("sha256").update(fs.readFileSync(path.join(x1Dir, "claimed_tools_actions_admin.json"))).digest("hex") },
      calls, completion: { ...run.completion, duration_ms: 0 } });
  }
  const file = path.join(import.meta.dir, "../../../evidence/external-relay/install_tool_loop.json");
  const expected = JSON.parse(fs.readFileSync(file, "utf8"));
  if (process.env.LLV_RELAY_WIRE_OUTPUT_ACTIONS) fs.writeFileSync(process.env.LLV_RELAY_WIRE_OUTPUT_ACTIONS, JSON.stringify({ ...expected, actions: runs }, null, 2) + "\n");
  expect(runs).toEqual(expected.actions);
});

// Opt-in live-model checks use only the local fake; credentials remain in the profile's auth source.
for (const engine of ["codex", "claude"] as const)
  for (const task of ["react", "meetup"])
    (process.env.LLV_RELAY_LIVE_ACTION_PROBE === "1" ? test : test.skip)(`${engine} live model ${task} uses only the requested action`, async () => {
      const accountHome = process.env[engine === "codex" ? "LLV_RELAY_LIVE_CODEX_HOME" : "LLV_RELAY_LIVE_CLAUDE_HOME"];
      if (!accountHome) throw new Error("live action probe account home is required");
      const request = x1Request("actions_admin");
      request.request_id = `rq_live_synthetic_${engine}_${task}`;
      request.input.tools = request.input.tools!.filter((tool) => ["react_to_message", "search_docs"].includes(tool.name));
      request.input.tool_guidance = null;
      request.input.instructions = "Answer the requester briefly using the supplied tools when needed.";
      request.input.request_text = task === "react" ? "React with 👍 to message m_b40b71a0a9d43622ee0e2e6a." : "When is the meetup?";
      request.input.short_term_memory = null;
      request.input.documents = [];
      request.input.conversation = request.input.conversation.filter(message => message.id === request.input.respond_to);
      const run = await runLoopCase({ request, live: { engine, home: accountHome }, response: (body) => {
        if ("tool" in body && body.tool === "react_to_message") return actionResponse("action_ok", body);
        return { body: { ...x1Results.ok, call_id: body.call_id, output: "The meetup is Friday." } };
      } });
      expect(run.completion).toMatchObject({ outcome: "answered" });
      const actions = run.calls.filter((call) => "tool" in call && call.tool === "react_to_message");
      expect(actions).toHaveLength(task === "react" ? 1 : 0);
    }, 180_000);


test("a read effect returned for an indexed action never restores handoff", async () => {
  const run = await runLoopCase({ role: "actions_admin", plan: actionPlan("generate_image", `{action:'handoff',text:'',reply_to:null,calls:[]}`),
    response: (body) => ({ body: { ...x1Results.not_permitted, call_id: body.call_id, tool: "generate_image" } }) });
  expect(projectionsOf(run)[0]).toMatchObject({ effect: "action", status: "denied", code: "not_permitted" });
  expect(run.rounds[1].schema.properties.action.enum).not.toContain("handoff");
  expect(run.completion).toMatchObject({ outcome: "failed", reason: "invalid_answer" });
});

// Captured by replaying the accepted slice 2b runner before enabling any slice 3 path.
test("chain switches preserve the service wire and legacy record fields", async () => {
  setRelaySwitch("chain_conversations", false);
  const fixtureFile = path.join(x1Dir, "switches-off-2b-hashes.json");
  const snapshot = JSON.parse(fs.readFileSync(fixtureFile, "utf8"));
  for (const surface of Object.values(snapshot.surfaces) as Record<string, unknown>[]) { delete surface.prompts; delete surface.schemas; }
  const cases = ["member", "admin", "owner", "anonymous_admin", "admin_owner_member", "actions_admin", "action_react", "action_ban"];
  const surfaces: Record<string, unknown> = {};
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const owner = { namespace: "test", id: "owner", display_name: "Owner", handle: null };
  async function replay(role: string, ownerTier?: boolean) {
    const request = x1Request(role.startsWith("action_") ? "actions_admin" : role);
    const run = await runLoopCase({ request, owner, ownerTier, relayId: "baseline_relay", ...(role.startsWith("action_") ? { plan: actionPlan(role === "action_react" ? "react_to_message" : "ban_participant") } : {}) });
    const record = { ...run.record, startedAt: "time", finishedAt: "time", durationMs: 0 };
    if (record.profile) { record.profile = { ...record.profile }; delete record.profile.pageRead; }
    const view = (await import("./store")).publicRelay({ ...run.paired, origin: "https://fixture.example", api_base: "https://fixture.example/v1", pairedAt: "time" });
    const legacyView = { ...view, targets: view.targets.map(({ grantStatus: _status, ...target }) => target) };
    return { calls: run.calls.map((call) => hash(JSON.stringify(call))), record: hash(JSON.stringify(record)), view: hash(JSON.stringify(legacyView)) };
  }
  for (const role of cases) surfaces[role] = await replay(role);
  if (process.env.LLV_RELAY_CAPTURE_2B) { fs.writeFileSync(process.env.LLV_RELAY_CAPTURE_2B, JSON.stringify({ ...snapshot, surfaces }, null, 2) + "\n"); return; }
  expect(surfaces).toEqual(snapshot.surfaces);
  for (const role of cases.filter(r => r !== "owner")) expect(await replay(role, true)).toEqual(snapshot.surfaces[role]);
  const switchFile = path.join(path.dirname(externalRelayFile("relays")), "switches.json");
  try {
    for (const raw of [JSON.stringify({ v: 1, chain_conversations: false, compact: false })]) {
      fs.writeFileSync(switchFile, raw);
      for (const role of cases) expect(await replay(role)).toEqual(snapshot.surfaces[role]);
    }
    setRelaySwitch("chain_conversations", false);
    for (const role of ["admin", "anonymous_admin", "actions_admin"]) expect(await replay(role)).toEqual(snapshot.surfaces[role]);
  } finally { fs.rmSync(switchFile, { force: true }); }
}, 30000);


test("short owner reply continues the earlier relay answer", async () => {
  const approval = "Роби";
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const message = contextRequest.input.conversation[0];
  const earlierText = "Can you fix the issue discussed here?";
  const answerText = "I can implement the fix and open a pull request. Shall I proceed?";
  const resolve = ownerContext.resolveOwnerReplyContext;
  const contexts: ReturnType<typeof resolve>[] = [];
  const accessor = spyOn(ownerContext, "resolveOwnerReplyContext").mockImplementation((request, owner) => {
    const context = resolve(request, owner);
    contexts.push(context);
    return context;
  });
  let launches = 0;
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, answer: { max_chars: 1000, progress: "none" }, input: {
      ...contextRequest.input, request_text: approval, requester: { ...contextRequest.input.requester, is_owner: true },
      conversation: [
        { ...message, id: "earlier-request", text: earlierText },
        { ...message, id: "earlier-answer", author: { key: "assistant", name: "Assistant", self: true }, text: answerText, reply_to: "earlier-request" },
        { ...message, text: approval, reply_to: "earlier-answer" },
      ],
    } }, undefined, { ownerPorts: {
      launch: async () => {
        launches++;
        expect(contexts.at(-1)).toMatchObject({ message_id: "earlier-answer", text: answerText, reply_to: "earlier-request",
          earlier_request: { message_id: "earlier-request", text: earlierText } });
        return { status: 202, body: { conversationId: "conversation_reply_fixture" } };
      },
      observe: async () => ({ state: "ended", finalText: relayReply("Fix completed.") }), stop: async () => {}, pollMs: 1,
    } });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: message.id } });
    expect(launches).toBe(1);
    expect(accessor).toHaveBeenCalledTimes(1);
  } finally { accessor.mockRestore(); await server.close(); }
});

test("owner message without a target selects an account and launches once", async () => {
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const select = spyOn(accountManager, "resolveHeadlessSpawn");
  let launches = 0;
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, request_id: "owner-unresolved", answer: { max_chars: 1000, progress: "none" },
      input: { ...contextRequest.input, request_text: "Роби", requester: { ...contextRequest.input.requester, is_owner: true },
        conversation: contextRequest.input.conversation.map(message => ({ ...message, text: "Роби", reply_to: null })) } }, undefined,
      { ownerPorts: { launch: async () => { launches++; return { status: 202, body: { conversationId: "conversation_unresolved_fixture" } }; },
        observe: async () => ({ state: "ended", finalText: relayReply("Please clarify.") }), stop: async () => {}, pollMs: 1 } });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", text: expect.any(String) } });
    expect(select).toHaveBeenCalled();
    expect(launches).toBe(1);
    expect(readRunLedger().runs).toEqual([]);
  } finally { select.mockRestore(); await server.close(); }
});

test("a non-owner short reply keeps the restricted answer path", async () => {
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const message = contextRequest.input.conversation[0];
  let launches = 0;
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, answer: { max_chars: 1000, progress: "none" }, input: {
      ...contextRequest.input, tools: [], request_text: "Роби", conversation: [
        { ...message, id: "earlier-answer", author: { key: "assistant", name: "Assistant", self: true }, text: "Shall I proceed?" },
        { ...message, text: "Роби", reply_to: "earlier-answer" },
      ],
    } }, undefined, {
      command: stub("const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Normal reply',reply_to:'m1'}));"),
      ownerPorts: { launch: async () => { launches++; throw new Error("a member cannot launch an owner agent"); },
        observe: async () => ({ state: "failed" }), stop: async () => {} },
    });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: message.id } });
    expect(launches).toBe(0);
    expect(readAnswerRecord(paired.id, paired.targets[0]!.id, contextRequest.request_id)?.profile).not.toHaveProperty("owner");
  } finally { await server.close(); }
});

for (const explicitReply of [false, true])
  test(`owner report custody restricts handoff only with an explicit reply (${explicitReply})`, async () => {
  const { Database } = await import("bun:sqlite");
  const { appendBridgeReports, recordBridgeReportTelegram } = await import("@/lib/bridge/store");
  const { recordPublishedRelayReference } = await import("./publishedReferences");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const directory = path.join(process.env.LLV_STATE_DIR!, "telegram");
  fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, "bot.sqlite");
  fs.rmSync(filename, { force: true });
  const db = new Database(filename);
  db.exec("CREATE TABLE chats (chat_id TEXT PRIMARY KEY, alias TEXT)");
  const chatId = String(2 ** 6), messageId = 2 ** 5 + Number(explicitReply);
  db.query("INSERT INTO chats VALUES (?, ?)").run(chatId, "report-room");
  db.close();
  const body = "Create a clone with one button? Confirm the start.";
  const report = appendBridgeReports([{ key: `owner-report-${explicitReply}`, project: "project-b", targetSeatConversationId: "seat-b",
    origin: { kind: "manager", conversationId: "seat-b", role: "orchestrator" }, class: "question", at: new Date().toISOString(), body,
    telegram: { chat: "report-room", html: body } }]).appended[0];
  recordBridgeReportTelegram(report.id, { state: "sent", messageIds: [messageId], at: new Date().toISOString() });
  recordPublishedRelayReference(paired.api_base, "/targets/target_1/messages", "POST", { chat_id: Number(chatId), message_id: messageId }, 200, { message_key: `posted-report-${explicitReply}`, replayed: false });
  let launches = 0;
  const accessor = spyOn(ownerContext, "resolveOwnerReplyContext");
  try {
    const result = await runClaimedRequest(paired, { ...contextRequest, request_id: "owner-report-reply", answer: { max_chars: 1000, progress: "none" },
      input: { ...contextRequest.input, request_text: "implement X in project-a", requester: { ...contextRequest.input.requester, is_owner: true },
        conversation: [
          { ...contextRequest.input.conversation[0], id: `posted-report-${explicitReply}`, text: "An altered history copy of the report." },
          ...contextRequest.input.conversation.map(message => ({ ...message, text: "/ai implement X in project-a", reply_to: explicitReply ? `posted-report-${explicitReply}` : null })),
        ] } }, undefined,
      { ownerPorts: { launch: async () => {
        launches++;
        if (explicitReply) expect(accessor).not.toHaveBeenCalled();
        else expect(accessor).toHaveBeenCalledTimes(1);
        return { status: 202, body: { conversationId: "conversation_report_reply" } };
      },
        observe: async () => {
          const run = readRunLedger().runs.find(run => run.requestId === "owner-report-reply")!;
          if (explicitReply) expect(run.ownerTurn?.bridgeReport).toMatchObject({ project: "project-b", sourceSeat: "seat-b", reportText: body });
          else expect(run.ownerTurn).not.toHaveProperty("bridgeReport");
          expect(ownerRelayTargetMatches(run.conversationId!, "project-a", "seat-a")).toBe(!explicitReply);
          expect(ownerRelayTargetMatches(run.conversationId!, "project-b", "seat-b")).toBe(true);
          return { state: "ended", finalText: relayReply("Передано до місця проєкту.") };
        }, stop: async () => {}, pollMs: 1 } });
    expect(result).toMatchObject({ outcome: "answered" });
    expect(launches).toBe(1);
  } finally { accessor.mockRestore(); await server.close(); fs.rmSync(filename, { force: true }); }
});

function ownerExecutionTimer(enabled: boolean) {
  // Exercise an admitted turn. A short real timer can instead expire while
  // attribution still holds the ledger and force asynchronous stop recording.
  const hardCapMs = 37_123;
  const timers = enabled ? spyOn(globalThis, "setTimeout") : undefined;
  let expired = false;
  return {
    timeoutMs: enabled ? hardCapMs : 4000,
    expireAfterAdmission() {
      if (!timers || expired) return;
      const timer = timers.mock.calls.findLast(([, delay]) => delay === hardCapMs);
      if (!timer || typeof timer[0] !== "function") throw Error("missing execution timer");
      expired = true;
      timer[0]();
    },
    expired: () => expired,
    restore: () => timers?.mockRestore(),
  };
}

for (const scenario of ["answer", "owner_tools", "lease_lost", "hard_cap", "invalid_request"] as const)
  test(`owner tier runner: ${scenario}`, async () => {
    const { contextRequest } = await import("./request.fixture");
    const { readConversations } = await import("./conversations");
    const switchFile = path.join(path.dirname(externalRelayFile("relays")), "switches.json");
    const bodies: Record<string, unknown>[] = [], stops: string[] = [], beats: Record<string, unknown>[] = [];
    const id = `owner_tier_${scenario}`;
    const deliveryRoutes: string[] = [];
    const server = await startTestRelay((req, body) => {
      if (req.url?.endsWith("/heartbeat")) {
        beats.push(body as Record<string, unknown>);
        return scenario === "lease_lost" && beats.length > 1 ? { status: 409, body: { error: { code: "lease_lost", message: "gone" } } } : { body: { status: "ok" } };
      }
      deliveryRoutes.push(req.url!);
      return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "ok" } };
    });
    const paired = relay(`${server.origin}/v1`);
    paired.targets[0]!.ownerTier = true;
    if (scenario === "owner_tools") paired.features = ownerFeatures;
    updateRelayStore(s => ({ ...s, relays: [paired] }));
    const request = { ...contextRequest, liveness: { ...contextRequest.liveness, heartbeat_interval_s: 2 }, request_id: id, chat: { key: "owner-group" }, owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: null },
      input: { ...contextRequest.input, ...(scenario === "owner_tools" ? { tools: ownerRequest().input.tools } : {}), requester: { ...contextRequest.input.requester, is_owner: scenario === "invalid_request" ? "true" : true } } };
    const conversationsBefore = readConversations();
    const cap = ownerExecutionTimer(scenario === "hard_cap");
    try {
      setRelaySwitch("chain_conversations", true);
      if (scenario === "owner_tools") setRelaySwitch("relay:owner_tools:enabled", true);
      const completion = await runClaimedRequest(paired, request, undefined, {
        command: "/missing-owner-must-never-run-cli", timeoutMs: cap.timeoutMs,
        ownerPorts: {
          launch: async body => { bodies.push(body); return { status: 202, body: { conversationId: "conversation_owner_runner" } }; },
          observe: async () => {
            expect(readRunLedger().runs[0]).toMatchObject({ conversationId: "conversation_owner_runner", childPid: null,
              ownerTurn: { request: { text: contextRequest.input.conversation[0]!.text, requestText: null } } });
            cap.expireAfterAdmission();
            if (!beats.length || scenario === "lease_lost" || scenario === "hard_cap") return { state: "running" };
            return { state: "ended", finalText: relayReply("Owner reply") };
          },
          stop: async (_id, action) => { stops.push(action); }, pollMs: 5,
        },
      });
      expect(cap.expired()).toBe(scenario === "hard_cap");
      expect(readConversations()).toEqual(conversationsBefore);
      expect(readRunLedger().runs).toEqual([]);
      if (scenario === "invalid_request") { expect(completion).toMatchObject({ outcome: "declined", reason: "invalid_request" }); expect(bodies).toEqual([]); }
      else {
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject({ cwd: os.homedir(), engine: "codex", model: "gpt-6-sol", effort: "low", accountId: "answer", clientAttemptId: `relay-owner-${id}`, mcpServers: ["viewer"], plugins: [] });
        expect(beats.length).toBeGreaterThan(0);
        expect(beats.every(b => !b.progress)).toBe(true);
        const record = readAnswerRecord(paired.id, "target_1", id);
        expect(record).toMatchObject({ profile: { webSearch: true, owner: true }, conversationId: "conversation_owner_runner" });
        if (scenario === "answer" || scenario === "owner_tools") { expect(completion).toMatchObject({ outcome: "answered", answer: { text: "Owner reply", reply_to: "m1" } }); expect(stops).toEqual([]); }
        if (scenario === "lease_lost") {
          expect(completion).toBeNull();
          expect(stops).toEqual(["interrupt"]);
          expect(deliveryRoutes).toEqual([]);
          expect(record).toMatchObject({ state: "finished", outcome: "lease_lost", delivery: null, finishedAt: expect.any(String) });
        }
        if (scenario === "hard_cap") { expect(completion).toMatchObject({ outcome: "answered", answer: { text: "Please try again." } }); expect(stops).toEqual(["interrupt"]); }
      }
    } finally { cap.restore(); fs.rmSync(switchFile, { force: true }); await server.close(); }
  });

test("owner tier run keeps an enrolment code in chat history out of its run ledger and answer record, and recovery replays", async () => {
  const { ownerRecoveryRequest } = await import("./ownerLateDelivery");
  const code = "DLG-0123456789AB";
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const id = "owner_history_code";
  const history = { ...contextRequest.input.conversation[0], id: "earlier", author: { key: "u2", name: "Person", self: false },
    text: `@clone please add me ${code}` };
  const request = { ...contextRequest, request_id: id, chat: { key: "owner-group" },
    input: { ...contextRequest.input, conversation: [history, ...contextRequest.input.conversation],
      requester: { ...contextRequest.input.requester, is_owner: true } } };
  let observed = false;
  try {
    const completion = await runClaimedRequest(paired, request, undefined, {
      command: "/missing-owner-must-never-run-cli", timeoutMs: 4000,
      ownerPorts: {
        launch: async body => {
          expect(JSON.stringify(body).includes(code)).toBe(false);
          return { status: 202, body: { conversationId: "conversation_owner_history" } };
        },
        observe: async () => {
          const ledger = fs.readFileSync(externalRelayFile("runs"), "utf8");
          expect(ledger.includes("DLG-")).toBe(false);
          expect(ledger.includes("[enrolment code]")).toBe(true);
          const run = readRunLedger().runs.find(run => run.requestId === id)!;
          const replay = ownerRecoveryRequest(run, paired);
          expect(replay).toMatchObject({ request_id: id, input: { conversation: [{ text: "@clone please add me [enrolment code]" }, { text: "Hello" }] } });
          expect(requestSchema.safeParse(replay).success).toBe(true);
          observed = true;
          return { state: "ended", finalText: relayReply("Owner reply") };
        },
        stop: async () => {}, pollMs: 5,
      },
    });
    expect(completion).toMatchObject({ outcome: "answered", answer: { text: "Owner reply" } });
    expect(observed).toBe(true);
    const record = readAnswerRecord(paired.id, "target_1", id);
    expect(record).not.toBeNull();
    expect(JSON.stringify(record).includes("DLG-")).toBe(false);
  } finally { await server.close(); }
});


// A row becomes visible before its async writer releases the lock. Let that
// writer finish before exercising a synchronous ledger operation.
function waitForRunWriter() {
  return withFileLockAsync(externalRelayFile("runs"), () => {}, Date.now() + 2000);
}

for (const phase of ["running", "pending"] as const) test(`owner cutoff through PATCH stops ${phase} host work and withholds late reply`, async () => {
  const { NextRequest } = await import("next/server");
  const { PATCH } = await import("@/app/api/external-relay/relays/[id]/route");
  const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
  const completions: unknown[] = [], stops: string[] = [];
  let notify!: () => void, release!: () => void;
  const reached = new Promise<void>(r => { notify = r; });
  const held = new Promise<void>(r => { release = r; });
  let working = false;
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const requestId = `cutoff_${phase}`;
  let done: ReturnType<typeof runClaimedRequest> | undefined;
  try {
    done = runClaimedRequest(paired, { ...contextRequest, request_id: requestId,
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      timeoutMs: 2000, ownerPorts: {
        launch: async () => {
          if (phase === "pending") { notify(); await held; }
          working = true;
          return { status: 202, body: { conversationId: `conversation_cutoff_${phase}` } };
        },
        observe: async () => { if (phase === "running") { notify(); await held; } return { state: "ended", finalText: "Late owner reply" }; },
        stop: async (_id, action) => { stops.push(action); working = false; }, pollMs: 1, stopRetryMs: 1,
      },
    });
    await reached;
    if (phase === "pending") await waitForRunWriter();
    const origin = "http://127.0.0.1:8899";
    const response = await PATCH(new NextRequest(`${origin}/api/external-relay/relays/${paired.id}`, {
      method: "PATCH", headers: { cookie: `llv_operator=${soloBrowserSession()}`, origin, host: "127.0.0.1:8899", "content-type": "application/json" },
      body: JSON.stringify({ target: { id: "target_1", enabled: false } }),
    }), { params: Promise.resolve({ id: paired.id }) });
    expect(response.status).toBe(200);
    if (phase === "pending") expect(readRunLedger().runs[0]?.ownerTurn).toMatchObject({ cancel: "kill" });
    release();
    expect(await done).toMatchObject({ outcome: "failed", reason: "cancelled" });
    await Bun.sleep(20);
    expect(working).toBe(false);
    expect(stops).toEqual([phase === "pending" ? "kill" : "interrupt"]);
    expect(JSON.stringify(completions)).not.toContain("Late owner reply");
    const record = readAnswerRecord(paired.id, "target_1", requestId);
    expect(record?.answer).toBeNull();
    expect(record?.conversationId).toBe(`conversation_cutoff_${phase}`);
    const { sweepExternalRelayOrphans } = await import("./poller");
    await sweepExternalRelayOrphans();
    expect(readRunLedger().runs).toEqual([]);
  } finally {
    release();
    try { await done; await dropRunAsync(requestId, Date.now() + 2000); }
    finally { await service.close(); }
  }
});

test("owner admission rechecks current store even when the claimed target object is stale", async () => {
  const service = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [{ ...paired, targets: [{ ...paired.targets[0]!, ownerTier: false }] }] }));
  let launches = 0;
  try {
    const completion = await runClaimedRequest(paired, { ...contextRequest, request_id: "stale_owner_admission",
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      ownerPorts: { launch: async () => { launches++; return { status: 202, body: {} }; }, observe: async () => ({ state: "failed" }), stop: async () => {} },
    });
    expect(launches).toBe(0); expect(completion?.outcome).toBe("failed");
    expect(readRunLedger().runs).toEqual([]);
  } finally { await service.close(); }
});

test("a member completion lease refusal never creates owner custody or retains target capacity", async () => {
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) {
      completions.push(body);
      return { status: 409, body: { error: { code: "lease_lost" } } };
    }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`);
  paired.targets[0]!.concurrency = 1;
  paired.targets[0]!.ownerTier = false;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const command = stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Member answer',reply_to:'m1'}));`);
  try {
    await runClaimedRequest(paired, { ...contextRequest, request_id: "member_lease_refusal",
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: false, is_admin: false } } }, undefined, { command });
    expect(completions).toHaveLength(1);
    expect(readRunLedger().runs.some(row => row.requestId === "member_lease_refusal")).toBe(false);
    expect(advertisedSlots(paired)).toEqual([{ target_id: "target_1", free: 1 }]);
  } finally { await service.close(); }
});

for (const trigger of ["hard_cap", "lease_lost"] as const) test(`owner ${trigger} retains pending execution and retries failed-stop custody`, async () => {
  const requestId = `stop_${trigger}`;
  const deliveryRoutes: string[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat") && trigger === "lease_lost" && (body as { seq: number }).seq > 1)
      return { status: 409, body: { error: { code: "lease_lost", message: "gone" } } };
    if (req.url?.endsWith("/complete") || req.url?.endsWith("/send")) deliveryRoutes.push(req.url);
    return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  let stops = 0, working = true, recover = false, finished = false;
  let firstStop: { mode: string; cutoff: string | undefined; leaseLost: boolean } | undefined;
  let reached!: () => void;
  const refused = new Promise<void>(r => { reached = r; });
  const cap = ownerExecutionTimer(trigger === "hard_cap");
  const ports = { launch: async () => ({ status: 202, body: { conversationId: `conversation_stop_${trigger}`, initialMessage: "delivered" } }),
    observe: async () => {
      cap.expireAfterAdmission();
      return { state: "running" as const };
    }, stopRetryMs: 1, pollMs: 1,
    stop: async (_conversationId: string, mode: "interrupt" | "kill") => {
      if (++stops === 1) {
        const turn = readRunLedger().runs.find(row => row.requestId === requestId)?.ownerTurn;
        firstStop = { mode, cutoff: turn?.cancel, leaseLost: !!turn?.leaseLoss };
      }
      if (stops === 3) reached();
      if (!recover) throw Error("control unavailable");
      working = false;
    } };
  let done: ReturnType<typeof runClaimedRequest> | undefined;
  try {
    done = runClaimedRequest(paired, { ...contextRequest, request_id: requestId, owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: null }, liveness: { ...contextRequest.liveness, heartbeat_interval_s: 2 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, { timeoutMs: cap.timeoutMs, ownerPorts: ports });
    void done.then(() => { finished = true; });
    await refused;
    await new Promise<void>(r => setImmediate(r));
    expect(cap.expired()).toBe(trigger === "hard_cap");
    expect(finished).toBe(false); expect(working).toBe(true);
    expect(firstStop).toEqual({ mode: "interrupt", cutoff: "interrupt", leaseLost: trigger === "lease_lost" });
    expect(readRunLedger().runs.find(row => row.requestId === requestId)).toMatchObject({
      conversationId: `conversation_stop_${trigger}`, ownerTurn: { cancel: "interrupt" },
    });
    expect(advertisedSlots(paired)[0]!.free).toBe(0);
    expect(relayActivity(paired.id).lastOutcome).toBe("owner_stop_pending");
    const { relayPollerStatus } = await import("./poller");
    const { noteRelayOutcome } = await import("./activity");
    noteRelayOutcome(paired.id, "failed:hard_cap");
    expect(relayPollerStatus(paired.id).lastOutcome).toBe("owner_stop_pending");
    recover = true;
    const completion = await done;
    if (trigger === "lease_lost") {
      expect(completion).toBeNull();
      expect(deliveryRoutes).toEqual([]);
      expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({
        state: "finished", outcome: "lease_lost", delivery: null, finishedAt: expect.any(String) });
    } else expect(completion).toMatchObject({ outcome: "answered" });
    expect(stops).toBeGreaterThan(3); expect(working).toBe(false); expect(readRunLedger().runs).toEqual([]);
  } finally { cap.restore(); recover = true; await done; await service.close(); }
});

for (const failure of ["observation", "turn-error", "observe-exception", "launch-exception", "launch-refusal", "invalid-launch"] as const)
for (const worker of [false, true]) test(`owner ${failure} keeps its reason in diagnostics and sends a human reply (worker=${worker})`, async () => {
  const completions: unknown[] = [], journal: unknown[][] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const reason = "fixture transport refused";
  const unsafe = `${reason} ${paired.credential} /srv/fixture/private.txt`;
  const source = failure === "observation" || failure === "turn-error" ? "observation" : failure.endsWith("exception") ? "exception" : "launch";
  const logging = spyOn(console, "error").mockImplementation((...args) => { journal.push(args); });
  try {
    const completion = await runClaimedRequestWithLeaseWorker(paired, { ...contextRequest, request_id: "owner_reason",
      answer: { ...contextRequest.answer, max_chars: 4000 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      leaseWorker: worker,
      ownerPorts: { launch: async () => {
        if (failure === "launch-exception") throw new Error(unsafe);
        if (failure === "launch-refusal") return { status: 503, body: { conversationId: "conversation_reason", code: "launch_refused", error: unsafe } };
        if (failure === "invalid-launch") return { status: 202, body: { error: unsafe } };
        return { status: 202, body: { conversationId: "conversation_reason" } };
      },
        observe: async () => {
          if (failure === "observe-exception") throw new Error(unsafe);
          if (failure === "turn-error") return { state: "ended", turnError: unsafe };
          return { state: "failed", conversationId: "conversation_reason", failure: { kind: "launch-failed", detail: unsafe } };
        },
        stop: async () => {} },
    });
    const record = readAnswerRecord(paired.id, "target_1", "owner_reason");
    expect(record).toMatchObject({ diagnostic: { source, message: expect.stringContaining(reason), ...(failure === "launch-refusal" ? { status: 503 } : {}) } });
    expect(completion).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Your request could not be completed. Please try again." } });
    expect(JSON.stringify(journal)).toContain("owner_reason");
    expect(JSON.stringify(journal)).toContain("fixture transport refused");
    expect(completions).toHaveLength(1);
    for (const surface of [completion, record, journal]) {
      expect(JSON.stringify(surface)).not.toContain(paired.credential);
      expect(JSON.stringify(surface)).not.toContain("/srv/fixture/private.txt");
    }
  } finally { logging.mockRestore(); await service.close(); }
});

test("an owner failure notice keeps its wire outcome, is recorded under its own outcome and journaled once without text", async () => {
  const completions: unknown[] = [], lines: Record<string, unknown>[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const requestId = "owner_notice_outcome";
  const logging = spyOn(console, "error").mockImplementation(() => {});
  const info = spyOn(console, "info").mockImplementation((...args) => {
    try {
      const line = JSON.parse(String(args[1])) as Record<string, unknown>;
      if (line.event === "relay_request_finished" && line.requestId === requestId) lines.push(line);
    } catch { /* Other journal lines carry no structured payload. */ }
  });
  try {
    const completion = await runClaimedRequestWithLeaseWorker(paired, { ...contextRequest, request_id: requestId,
      answer: { ...contextRequest.answer, max_chars: 4000 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      leaseWorker: false,
      ownerPorts: { launch: async () => { throw new Error("fixture launch refused"); },
        observe: async () => ({ state: "failed", conversationId: "conversation_notice", failure: { kind: "launch-failed", detail: "fixture" } }),
        stop: async () => {} },
    });
    // The requester does get a reply, so the service still sees `answered`.
    expect(completion?.outcome).toBe("answered");
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ outcome: "answered" });
    expect(relayOutcomeLabel(completion)).toBe("failure_notice");
    const record = readAnswerRecord(paired.id, "target_1", requestId);
    expect(record).toMatchObject({ outcome: "failure_notice", delivery: "accepted", state: "finished" });
    expect(record?.diagnostic?.source).toBeTruthy();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ outcome: "failure_notice", delivery: "accepted", diagnosticSource: record!.diagnostic!.source,
      owner: true, relayId: paired.id, answerEngine: "codex", answerRoute: "owner", ownerIntent: null });
    expect(typeof lines[0]!.durationMs).toBe("number");
    expect("promptBytes" in lines[0]!).toBe(true);
    const text = completion?.outcome === "answered" ? completion.answer.text : "";
    expect(text.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines[0])).not.toContain(text);
    expect(Object.keys(lines[0]!).sort()).toEqual(["answerEngine", "answerRoute", "delivery", "diagnosticSource", "durationMs",
      "event", "outcome", "owner", "ownerIntent", "promptBytes", "relayId", "requestId", "targetId"]);
  } finally { logging.mockRestore(); info.mockRestore(); await service.close(); }
});

for (const worker of [false, true]) test(`owner runner exception is recorded before the stop wait and answered after confirmed stop (worker=${worker})`, async () => {
  const relayStore = await import("./store");
  const completions: unknown[] = [], journal: unknown[][] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const requestId = `owner_runner_exception_${worker}`;
  const unsafe = `fixture ledger write refused ${paired.credential} /srv/fixture/private.txt`;
  const conversationId = `conversation_runner_exception_${worker}`;
  const write = relayStore.changeRunAsync;
  let armed = false, writes = 0, stops = 0;
  let stopReached!: () => void, confirm!: () => void;
  const stopping = new Promise<void>(r => { stopReached = r; });
  const confirmed = new Promise<void>(r => { confirm = r; });
  const writer = spyOn(relayStore, "changeRunAsync").mockImplementation(async (...args) => {
    if (armed && ++writes === 1) throw Error(unsafe);
    return write(...args);
  });
  const logging = spyOn(console, "error").mockImplementation((...args) => { journal.push(args); });
  let done: ReturnType<typeof runClaimedRequestWithLeaseWorker> | undefined, finished = false;
  try {
    done = runClaimedRequestWithLeaseWorker(paired, { ...contextRequest, request_id: requestId,
      answer: { ...contextRequest.answer, max_chars: 4000 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      leaseWorker: worker,
      ownerPorts: { launch: async () => { armed = true; return { status: 202, body: { conversationId } }; },
        observe: async () => ({ state: "running", conversationId }),
        stop: async () => { stops++; stopReached(); await confirmed; }, stopRetryMs: 1, pollMs: 1 },
    });
    void done.then(() => { finished = true; });
    await stopping;
    await new Promise<void>(r => setImmediate(r));
    // While host control is still unconfirmed the first failure is already
    // readable in the answer record, the journal and durable owner custody.
    expect(writes).toBeGreaterThan(1); expect(finished).toBe(false); expect(completions).toEqual([]);
    expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({ diagnostic: { source: "exception", message: expect.stringContaining("fixture ledger write refused") } });
    expect(JSON.stringify(journal)).toContain(requestId);
    expect(JSON.stringify(journal)).toContain("fixture ledger write refused");
    expect(readRunLedger().runs.find(r => r.requestId === requestId)).toMatchObject({ ownerTurn: { cancel: expect.any(String),
      diagnostic: { source: "exception", message: expect.stringContaining("fixture ledger write refused") } } });
    expect(readRunLedger().runs.find(r => r.requestId === requestId)!.ownerTurn!.confirmed).not.toBe(true);
    confirm();
    const completion = await done;
    expect(stops).toBeGreaterThan(0);
    expect(completion).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Your request could not be completed. Please try again." } });
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ outcome: "answered", answer: { text: "Your request could not be completed. Please try again." } });
    const record = readAnswerRecord(paired.id, "target_1", requestId);
    expect(record).toMatchObject({ diagnostic: { source: "exception" }, answer: { text: "Your request could not be completed. Please try again." } });
    for (const surface of [completion, record, journal, completions]) {
      expect(JSON.stringify(surface)).not.toContain(paired.credential);
      expect(JSON.stringify(surface)).not.toContain("/srv/fixture/private.txt");
    }
  } finally {
    confirm(); await done; writer.mockRestore(); logging.mockRestore();
    dropRun(requestId); await service.close();
  }
});

for (const worker of [false, true]) test(`owner runner exception with a refused stop answers at the request bound and keeps execution custody (worker=${worker})`, async () => {
  const relayStore = await import("./store");
  const completions: { body: unknown; at: number }[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete") || req.url?.endsWith("/send")) completions.push({
      body: req.url.endsWith("/send") ? { outcome: "answered", answer: { action: "reply", text: (body as { text: string }).text, reply_to: "m1" } } : body,
      at: Date.now(),
    });
    return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  paired.targets[0]!.hardCapMinutes = 1500 / 60_000;
  setRelaySwitch("chain_conversations", true);
  const requestId = `owner_exception_bound_${worker}`;
  const conversationId = `conversation_exception_bound_${worker}`;
  const write = relayStore.changeRunAsync;
  let armed = false, writes = 0, stops = 0, recover = false;
  const writer = spyOn(relayStore, "changeRunAsync").mockImplementation(async (...args) => {
    if (armed && ++writes === 1) throw Error("fixture ledger write refused");
    return write(...args);
  });
  const logging = spyOn(console, "error").mockImplementation(() => {});
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => { armed = true; return { status: 202, body: { conversationId } }; },
    observe: async () => ({ state: "running", conversationId }),
    stop: async () => { stops++; if (!recover) throw Error("owner relay conversation control refused"); }, stopRetryMs: 5, pollMs: 1,
  };
  const deadlineAt = Date.now() + 1500;
  let done: ReturnType<typeof runClaimedRequestWithLeaseWorker> | undefined;
  try {
    done = runClaimedRequestWithLeaseWorker(paired, { ...contextRequest, owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: 12 }, request_id: requestId, deadline_at: new Date(deadlineAt).toISOString(),
      answer: { ...contextRequest.answer, max_chars: 4000 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, { leaseWorker: worker, ownerPorts: ports });
    const completion = await done;
    // One readable completion at the request bound while the stop is refused.
    expect(completion).toMatchObject({ outcome: "answered", answer: { action: "reply", text: expect.stringMatching(/ran out of time/i) } });
    expect(completions).toHaveLength(1);
    expect(completions[0]!.at).toBeGreaterThanOrEqual(deadlineAt - 50);
    expect(stops).toBeGreaterThan(0);
    const held = readRunLedger().runs.find(r => r.requestId === requestId)!;
    expect(held).toMatchObject({ completionAccepted: true, ownerTurn: { cancel: expect.any(String),
      diagnostic: { source: "exception", message: expect.stringContaining("fixture ledger write refused") } } });
    expect(held.ownerTurn!.confirmed).toBeUndefined();
    expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({ diagnostic: { source: "exception" } });
    // Later recovery confirms the stop and sends nothing more.
    recover = true;
    while (!readRunLedger().runs.find(r => r.requestId === requestId)?.ownerTurn?.confirmed) await Bun.sleep(5);
    await waitForRunWriter();
    await sweepExternalRelayOrphans(ports);
    expect(readRunLedger().runs.find(r => r.requestId === requestId)).toBeUndefined();
    expect(completions).toHaveLength(1);
  } finally {
    recover = true; await done; writer.mockRestore(); logging.mockRestore();
    try { await dropRunAsync(requestId, Date.now() + 2000); }
    finally { await service.close(); }
  }
}, 15000);

for (const recovery of ["answered", "revoked", "completed", "expired", "legacy-diagnostic"] as const)
test(`a fresh process recovers an abandoned diagnosed owner failure: ${recovery}`, async () => {
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete") || req.url?.endsWith("/send")) completions.push(
      req.url.endsWith("/send") ? { outcome: "answered", answer: { action: "reply", text: (body as { text: string }).text, reply_to: "m1" } } : body,
    );
    return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const requestId = `owner_restart_${recovery}`;
  const conversationId = `conversation_restart_${recovery}`;
  const reason = "fixture launch refused";
  const request = { ...contextRequest, owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: 12 }, request_id: requestId, claimed_at: new Date().toISOString(), deadline_at: new Date(Date.now() + 60_000).toISOString(),
    answer: { ...contextRequest.answer, max_chars: 4000 },
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } };
  // The real runner produces the custody; its process then exits while the
  // stop is still refused, as a Viewer restart would leave it.
  const child = Bun.spawn([process.execPath, "-e", `
    import { accountManager } from './src/lib/accounts/manager.ts';
    import { runClaimedRequest } from './src/lib/externalRelay/runner.ts';
    import { readRelayStore, readRunLedger } from './src/lib/externalRelay/store.ts';
    const home = process.env.FIXTURE_HOME;
    accountManager.resolveHeadlessSpawn = () => ({ kind: 'available', account: { engine: 'codex', accountId: 'answer', kind: 'managed', home, transcriptRoot: home, env: { ...process.env } } });
    const request = JSON.parse(process.env.FIXTURE_REQUEST);
    void runClaimedRequest(readRelayStore().relays[0], request, undefined, { leaseWorker: false, ownerPorts: {
      launch: async () => ({ status: 503, body: { conversationId: process.env.FIXTURE_CONVERSATION, code: 'launch_refused', error: process.env.FIXTURE_REASON } }),
      observe: async () => ({ state: 'running', conversationId: process.env.FIXTURE_CONVERSATION }),
      stop: async () => { throw new Error('control unavailable'); }, stopRetryMs: 5, pollMs: 5 } });
    for (;;) {
      const row = readRunLedger().runs.find(r => r.requestId === request.request_id);
      if (row?.ownerTurn?.cancel && row.ownerTurn.failureReply) process.exit(0);
      await Bun.sleep(5);
    }`], { cwd: process.cwd(), env: { ...process.env, FIXTURE_HOME: home, FIXTURE_REQUEST: JSON.stringify(request),
    FIXTURE_CONVERSATION: conversationId, FIXTURE_REASON: `${reason} ${paired.credential}` },
    stdout: "ignore", stderr: "inherit", timeout: 20_000 });
  const logging = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await child.exited).toBe(0);
    const held = readRunLedger().runs.find(r => r.requestId === requestId)!;
    expect(held).toMatchObject({ ownerPid: child.pid, conversationId, ownerTurn: { cancel: expect.any(String),
      diagnostic: { source: "launch", message: expect.stringContaining(reason) },
      failureReply: { until: new Date(Date.parse(request.deadline_at)).toISOString(), answer: { action: "reply", text: "Your request could not be completed. Please try again." } } } });
    expect(held.ownerTurn!.confirmed).toBeUndefined();
    expect(JSON.stringify(held)).not.toContain(paired.credential);
    expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({ state: "running", diagnostic: { source: "launch" } });
    expect(completions).toEqual([]);
    if (recovery === "revoked") updateRelayStore(s => ({ ...s, relays: s.relays.map(r => ({ ...r, targets: r.targets.map(t => ({ ...t, enabled: false })) })) }));
    if (recovery === "completed") changeRun(requestId, r => ({ ...r, completionAccepted: true }));
    if (recovery === "expired") changeRun(requestId, r => ({ ...r, ownerTurn: { ...r.ownerTurn!, failureReply: { ...r.ownerTurn!.failureReply!, until: new Date(Date.now() - 1).toISOString() } } }));
    if (recovery === "legacy-diagnostic") changeRun(requestId, r => ({ ...r, ownerTurn: { ...r.ownerTurn!, confirmed: true,
      failureReply: { ...r.ownerTurn!.failureReply!, answer: { ...r.ownerTurn!.failureReply!.answer,
        text: "Агент не зміг завершити запит. Причина: RelayStoreBusy: relay store is busy" } } } }));
    const ports: import("./ownerRun").OwnerRunPorts = {
      launch: async () => { throw Error("must not launch"); },
      observe: async () => ({ state: "running", conversationId }),
      stop: async () => {}, stopRetryMs: 1,
    };
    await sweepExternalRelayOrphans(ports);
    if (recovery === "answered" || recovery === "expired" || recovery === "legacy-diagnostic") {
      expect(completions).toEqual([expect.objectContaining({ outcome: "answered",
        answer: expect.objectContaining({ action: "reply", text: "Your request could not be completed. Please try again." }) })]);
      expect(JSON.stringify(completions)).not.toContain("RelayStoreBusy");
      expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({ state: "finished", outcome: "failure_notice", delivery: "accepted",
        diagnostic: { source: "launch" }, answer: { text: "Your request could not be completed. Please try again." } });
    } else if (recovery === "completed") {
      expect(completions).toEqual([]);
    } else {
      expect(completions).toEqual([{ lease_id: request.lease_id, outcome: "failed", reason: "install_restarted", detail: null }]);
      expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({ outcome: "failed:install_restarted", answer: null });
    }
    expect(readRunLedger().runs.find(r => r.requestId === requestId)).toBeUndefined();
    await sweepExternalRelayOrphans(ports);
    expect(completions.length).toBe(recovery === "completed" ? 0 : 1);
    expect(JSON.stringify(completions)).not.toContain(paired.credential);
  } finally {
    logging.mockRestore(); dropRun(requestId); await service.close();
  }
}, 30000);

for (const seam of ["continuation-receipt", "fresh-receipt"] as const)
for (const worker of [false, true]) test(`owner ${seam} failure keeps its runtime reason through the production observation (worker=${worker})`, async () => {
  const registryModule = await import("@/lib/agent/registry");
  const { AgentRegistry } = registryModule;
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const { observeOwnerContinuation, observeOwnerTurn } = await import("./ownerRun");
  const completions: unknown[] = [], journal: unknown[][] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete") || req.url?.endsWith("/send")) completions.push(
      req.url.endsWith("/send") ? { outcome: "answered", answer: { action: "reply", text: (body as { text: string }).text, reply_to: "m1" } } : body,
    );
    return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  if (seam === "continuation-receipt") setRelaySwitch("chain_conversations", true);
  const reason = `fixture runtime rejected the ${seam}`;
  const unsafe = `${reason} ${paired.credential} /srv/fixture/private.txt`;
  const cwd = fs.mkdtempSync(path.join(root, "owner-observation-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sources = { registry: () => registry, now: () => Date.now(),
    liveness: async () => [{ reason: "host_gone_turn_open" }] } as unknown as Parameters<typeof observeOwnerTurn>[1];
  const prefix = `${seam}-${worker}`;
  const first = { ...contextRequest, request_id: `${prefix}-first`, chat: { key: `fixture-${prefix}` },
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } };
  const requestId = seam === "continuation-receipt" ? `${prefix}-next` : `${prefix}-fresh`;
  let launched: string | null = null;
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => {
      if (seam === "continuation-receipt") {
        const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", clientAttemptId: `relay-owner-${prefix}-first`,
          conversationId: `conversation_${prefix}` });
        if (begun.kind !== "created") throw Error("owner conversation fixture unavailable");
        return { status: 202, body: { conversationId: begun.receipt.conversationId } };
      }
      const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", clientAttemptId: `relay-owner-${requestId}` });
      if (begun.kind !== "created") throw Error("owner receipt fixture unavailable");
      registry.failSpawn(begun.receipt.launchId, unsafe);
      launched = begun.receipt.conversationId;
      return { status: 202, body: { conversationId: launched } };
    },
    // The runtime refuses the held continuation; its receipt is read through
    // the production send settlement, as observeOwnerContinuation does by default.
    continue: async turn => {
      const held = registry.holdDelivery(turn.conversationId! as `conversation_${string}`, "Fixture continuation", turn.clientAttemptId, "text", [], null,
        { operationId: turn.continuation!.operationId });
      registry.terminalizeHeldDelivery(held.id, unsafe);
      return { ok: true, structured: true, target: turn.conversationId!, outcome: "held", operationId: turn.continuation!.operationId };
    },
    observe: async turn => !turn.continuation
      ? seam === "fresh-receipt" ? observeOwnerTurn(turn, sources) : { state: "ended", finalText: relayReply("Done") }
      : observeOwnerContinuation(turn, sources),
    stop: async () => {}, stopRetryMs: 1, pollMs: 1,
  };
  const lookup = spyOn(registryModule, "agentRegistry").mockReturnValue(registry);
  const logging = spyOn(console, "error").mockImplementation((...args) => { journal.push(args); });
  try {
    if (seam === "continuation-receipt") {
      expect((await runClaimedRequestWithLeaseWorker(paired, first, undefined, { leaseWorker: worker, ownerPorts: ports }))?.outcome).toBe("answered");
      completions.length = 0;
    }
    const answer = { ...contextRequest.answer, max_chars: 4000 };
    const request = seam === "continuation-receipt"
      ? { ...first, answer, request_id: requestId, claimed_at: new Date().toISOString(), deadline_at: new Date(Date.now() + 20_000).toISOString(),
        input: { ...first.input, respond_to: "next", conversation: [{ ...first.input.conversation[0]!, id: "next", reply_to: first.input.respond_to }] } }
      : { ...contextRequest, answer, request_id: requestId, input: first.input };
    const completion = await runClaimedRequestWithLeaseWorker(paired, request, undefined, { leaseWorker: worker, ownerPorts: ports });
    if (seam === "fresh-receipt") {
      expect(launched).not.toBeNull();
      // Host-died evidence is kept beside the original receipt error.
      expect(await observeOwnerTurn({ clientAttemptId: `relay-owner-${requestId}`, conversationId: launched, claimedAt: new Date().toISOString() }, sources))
        .toMatchObject({ state: "failed", failure: { kind: "host-died", detail: expect.stringContaining(reason) } });
    }
    const record = readAnswerRecord(paired.id, "target_1", requestId);
    expect(record).toMatchObject({ diagnostic: { source: "observation", message: expect.stringContaining(reason) } });
    const text = seam === "continuation-receipt"
      ? "This request was not carried out: the agent session did not start. Send it again. Your next message starts a new conversation."
      : "Your request could not be completed. Please try again.";
    const expected = { outcome: "answered", answer: { action: "reply", text, reply_to: request.input.respond_to } };
    expect(completion).toMatchObject(expected);
    expect(completions).toHaveLength(1);
    expect(completions).toMatchObject([expected]);
    expect(JSON.stringify(journal)).toContain(requestId);
    expect(JSON.stringify(journal)).toContain(reason);
    for (const surface of [completion, record, journal, completions]) {
      expect(JSON.stringify(surface)).not.toContain(paired.credential);
      expect(JSON.stringify(surface)).not.toContain("/srv/fixture/private.txt");
    }
  } finally {
    logging.mockRestore(); lookup.mockRestore(); registry.close(); setRelaySwitch("chain_conversations", false);
    fs.rmSync(cwd, { recursive: true, force: true }); await service.close();
  }
});

for (const failure of ["exception", "refusal"] as const)
for (const worker of [false, true]) test(`owner admission registry ${failure} releases capacity before the next claim (worker=${worker})`, async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const { ownerAttemptHasNoExecution } = await import("./ownerRun");
  const { relayClaimBody } = await import("./poller");
  const { relayCall } = await import("./client");
  const reason = "transcript registry changed during admission";
  const next = { ...contextRequest, answer: { ...contextRequest.answer, max_chars: 4000 }, request_id: `registry-${failure}-next-${worker}`,
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } };
  const claims: unknown[] = [], completions: unknown[] = [], journal: unknown[][] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/claim")) {
      claims.push(body);
      return { body: { request: next } };
    }
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const cwd = fs.mkdtempSync(path.join(root, "owner-registry-refusal-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const requestId = `registry-${failure}-${worker}`;
  let launches = 0, stops = 0;
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => {
      expect(advertisedSlots(paired)[0]!.free).toBe(0);
      if (++launches > 1) return { status: 202, body: { conversationId: "conversation_next_request" } };
      const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", clientAttemptId: `relay-owner-${requestId}` });
      if (begun.kind !== "created") throw Error("owner receipt fixture unavailable");
      registry.failSpawn(begun.receipt.launchId, reason);
      expect(registry.releaseStructuredSpawnAdmissionOwner(begun.receipt.launchId, begun.receipt.admissionOwner!).released).toBe(true);
      expect(registry.conversation(begun.receipt.conversationId)).toBeNull();
      if (failure === "exception") throw Error(reason);
      return { status: 409, body: { conversationId: begun.receipt.conversationId, error: reason } };
    },
    observe: async () => ({ state: "ended", finalText: relayReply("Next request completed") }),
    noExecution: async run => ownerAttemptHasNoExecution(run, registry),
    stop: async () => { stops++; throw Error("unregistered conversation cannot be stopped"); },
  };
  const logging = spyOn(console, "error").mockImplementation((...args) => { journal.push(args); });
  try {
    const failed = await runClaimedRequestWithLeaseWorker(paired, { ...next, request_id: requestId }, undefined, { leaseWorker: worker, ownerPorts: ports });
    expect(failed).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Your request could not be completed. Please try again." } });
    expect(readAnswerRecord(paired.id, "target_1", requestId)).toMatchObject({ diagnostic: { source: failure === "exception" ? "exception" : "launch", message: expect.stringContaining(reason) } });
    expect(stops).toBe(0);
    // No sweep or elapsed stop bound: the very next wire claim has capacity.
    expect(advertisedSlots(paired)[0]!.free).toBe(1);
    const claimed = await relayCall<{ request: unknown }>(paired.api_base, "/requests/claim", "POST", relayClaimBody(paired), paired.credential);
    expect(claims).toEqual([expect.objectContaining({ slots: [{ target_id: "target_1", free: 1 }] })]);
    expect(claimed.body?.request).toEqual(next);
    expect(await runClaimedRequestWithLeaseWorker(paired, claimed.body?.request, undefined, { leaseWorker: worker, ownerPorts: ports }))
      .toMatchObject({ outcome: "answered", answer: { text: "Next request completed" } });
    expect(launches).toBe(2); expect(completions).toHaveLength(2);
    expect(JSON.stringify(journal)).toContain(reason);
    expect(JSON.stringify(journal)).not.toContain("stop remains pending");
  } finally {
    logging.mockRestore(); dropRun(requestId); dropRun(next.request_id); registry.close();
    fs.rmSync(cwd, { recursive: true, force: true }); await service.close();
  }
}, 15_000);

test("owner stop custody with no registered execution releases the target on the next sweep and keeps its record", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const { ownerAttemptHasNoExecution } = await import("./ownerRun");
  const { relayPollerStatus } = await import("./poller");
  const relayStore = await import("./store");
  const service = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.engine = "claude"; paired.targets[0]!.model = "opus";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const cwd = fs.mkdtempSync(path.join(root, "owner-no-execution-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal: unknown[][] = [];
  const logging = spyOn(console, "error").mockImplementation((...args) => { journal.push(args); });
  // The two failed runs exactly as the run ledger kept them: admission
  // complete, kill cutoff, no capacity release, no confirmation, a
  // conversation the Viewer never registered, and an owner process that is gone.
  const rows = ["incident-row-a", "incident-row-b"].map((requestId, index) => {
    const clientAttemptId = `relay-owner-${requestId}`;
    const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured", clientAttemptId });
    if (begun.kind !== "created") throw Error("owner receipt fixture unavailable");
    registry.failSpawn(begun.receipt.launchId, "structured spawn runtime snapshot has no session after 300000ms");
    // The launch owner conclusively handed admission back after the failure.
    expect(registry.releaseStructuredSpawnAdmissionOwner(begun.receipt.launchId, begun.receipt.admissionOwner!).released).toBe(true);
    const row: import("./store").RunRecord = { requestId, leaseId: `lease-${index}`, relayId: paired.id, targetId: "target_1",
      childPid: null, childIdentity: null, ownerPid: 999999999, ownerIdentity: "gone", runDir: "",
      startedAt: new Date(Date.now() - (index + 1) * 60_000).toISOString(), conversationId: begun.receipt.conversationId,
      ownerTurn: { clientAttemptId, admissionComplete: true, cancel: "kill" } };
    return row;
  });
  relayStore.updateRunLedger(ledger => ({ ...ledger, runs: rows }));
  let stops = 0;
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => { throw Error("must not launch"); },
    observe: async () => ({ state: "running", firstMessagePending: true }),
    stop: async () => { stops++; throw Error("owner relay conversation control refused"); },
    noExecution: async run => ownerAttemptHasNoExecution(run, registry), stopRetryMs: 1,
  };
  try {
    for (const row of rows) expect(registry.conversation(row.conversationId as `conversation_${string}`)).toBeNull();
    expect(advertisedSlots(paired)[0]!.free).toBe(0);
    await sweepExternalRelayOrphans(ports);
    expect(stops).toBe(0);
    // The next claim tick advertises the slot and a new request reserves it.
    expect(advertisedSlots(paired)[0]!.free).toBe(1);
    expect(reserveRun({ ...rows[0]!, requestId: "next-claim", ownerTurn: undefined, conversationId: undefined, ownerPid: process.pid, ownerIdentity: null }, 1)).toBe("added");
    dropRun("next-claim");
    // Each custody record stays with its cutoff, and the journal says why its
    // slot was released; the settled completion marks it as cleanup only.
    for (const row of rows) {
      expect(readRunLedger().runs.find(r => r.requestId === row.requestId)).toMatchObject({ capacityReleased: true, conversationId: row.conversationId,
        ownerTurn: { cancel: "kill", admissionComplete: true, confirmed: true, released: { reason: "no_execution" } } });
      expect(JSON.stringify(journal)).toContain(row.requestId);
    }
    expect(JSON.stringify(journal)).toContain("no_execution");
    expect(JSON.stringify(journal)).not.toContain("stop remains pending");
    expect(relayPollerStatus(paired.id).lastOutcome).not.toBe("owner_stop_pending");
    // A later sweep neither retries control nor drops the retained record.
    await sweepExternalRelayOrphans(ports);
    expect(stops).toBe(0); expect(readRunLedger().runs).toHaveLength(2);
    // Retention is bounded.
    relayStore.updateRunLedger(ledger => ({ ...ledger, runs: ledger.runs.map(r => ({ ...r, ownerTurn: { ...r.ownerTurn!,
      released: { ...r.ownerTurn!.released!, at: new Date(Date.now() - relayStore.OWNER_RELEASED_CUSTODY_RETENTION_MS - 1).toISOString() } } })) }));
    await sweepExternalRelayOrphans(ports);
    expect(readRunLedger().runs).toEqual([]);
  } finally {
    logging.mockRestore(); registry.close();
    relayStore.updateRunLedger(ledger => ({ ...ledger, runs: ledger.runs.filter(r => !rows.some(row => row.requestId === r.requestId)) }));
    fs.rmSync(cwd, { recursive: true, force: true }); await service.close();
  }
});

test("owner launch custody retained by a live admission owner is no proof of no execution", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const { ownerAttemptHasNoExecution } = await import("./ownerRun");
  const relayStore = await import("./store");
  const service = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const cwd = fs.mkdtempSync(path.join(root, "owner-live-admission-"));
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const logging = spyOn(console, "error").mockImplementation(() => {});
  const requestId = "live-admission-row";
  const clientAttemptId = `relay-owner-${requestId}`;
  const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd, transport: "structured", clientAttemptId });
  if (begun.kind !== "created") throw Error("owner receipt fixture unavailable");
  registry.failSpawn(begun.receipt.launchId, "fixture structured launch failed");
  const row: import("./store").RunRecord = { requestId, leaseId: "lease", relayId: paired.id, targetId: "target_1",
    childPid: null, childIdentity: null, ownerPid: 999999999, ownerIdentity: "gone", runDir: "", startedAt: new Date().toISOString(),
    conversationId: begun.receipt.conversationId, ownerTurn: { clientAttemptId, admissionComplete: true, cancel: "kill" } };
  relayStore.updateRunLedger(ledger => ({ ...ledger, runs: [row] }));
  let stops = 0;
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => { throw Error("must not launch"); },
    observe: async () => ({ state: "running", firstMessagePending: true }),
    stop: async () => { stops++; throw Error("owner relay conversation control refused"); },
    noExecution: async run => ownerAttemptHasNoExecution(run, registry), stopRetryMs: 1,
  };
  try {
    // The failed receipt still names this live process as its launch owner.
    const receipt = registry.spawnReceiptForClientAttempt(clientAttemptId)!;
    expect(receipt).toMatchObject({ state: "failed", key: null });
    expect(receipt.admissionOwner?.pid).toBe(process.pid);
    expect(registry.conversation(row.conversationId as `conversation_${string}`)).toBeNull();
    expect(ownerAttemptHasNoExecution(row, registry)).toBe(false);
    await sweepExternalRelayOrphans(ports);
    expect(stops).toBe(3);
    const held = readRunLedger().runs.find(r => r.requestId === requestId)!;
    expect(held.ownerTurn?.confirmed).toBeUndefined(); expect(held.ownerTurn?.released).toBeUndefined();
    expect(held.capacityReleased).toBeUndefined();
    // Once the launch owner hands admission back, the same row is proven idle.
    expect(registry.releaseStructuredSpawnAdmissionOwner(receipt.launchId, receipt.admissionOwner!).released).toBe(true);
    expect(ownerAttemptHasNoExecution(row, registry)).toBe(true);
    await sweepExternalRelayOrphans(ports);
    expect(stops).toBe(3);
    expect(readRunLedger().runs.find(r => r.requestId === requestId)).toMatchObject({ capacityReleased: true,
      ownerTurn: { confirmed: true, released: { reason: "no_execution" } } });
  } finally {
    logging.mockRestore(); registry.close(); dropRun(requestId);
    fs.rmSync(cwd, { recursive: true, force: true }); await service.close();
  }
});

for (const releaseFails of [false, true]) for (const worker of [false, true]) test(`a live owner run whose stop never confirms quarantines at its bound and settles once (worker=${worker}, releaseFails=${releaseFails})`, async () => {
  const { OWNER_STOP_PENDING_LIMIT_MS } = await import("./ownerRun");
  const completions: unknown[] = [];
  let completionArrived!: () => void, releaseCompletion!: () => void;
  const completionReady = new Promise<void>(resolve => { completionArrived = resolve; });
  const completionGate = new Promise<void>(resolve => { releaseCompletion = resolve; });
  const service = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/complete") || req.url?.endsWith("/send")) completions.push(
      req.url.endsWith("/send") ? { outcome: "answered", answer: { action: "reply", text: (body as { text: string }).text, reply_to: "m1" } } : body,
    );
    if (req.url?.endsWith("/complete") || req.url?.endsWith("/send")) { completionArrived(); await completionGate; }
    return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.fallback = "none";
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  paired.targets[0]!.hardCapMinutes = 1500 / 60_000;
  const requestId = `live_stop_bound_${worker}`;
  const chains = await import("./conversations");
  const release = chains.releaseConversationAsync;
  let refusedRelease = false;
  const releasing = spyOn(chains, "releaseConversationAsync").mockImplementation(async (...args) => {
    if (releaseFails && !refusedRelease && args[1].state === "broken") {
      refusedRelease = true; throw Error("fixture chain lock unavailable");
    }
    return release(...args);
  });
  const chainRequest = requestSchema.parse({ ...contextRequest, request_id: `${requestId}-previous`, chat: { key: `bounded-stop-${worker}` } });
  const previous = (await chains.reserveChainConversationAsync(paired, paired.targets[0]!, chainRequest, "owner-tier", Date.now() + 5000))!;
  await chains.releaseConversationAsync(previous.id, { conversationId: `conversation_live_stop_bound_${worker}` }, Date.now() + 5000, chainRequest.request_id);
  let stops = 0, skew = 0, finished = false, recover = false;
  let reached!: () => void;
  const refused = new Promise<void>(r => { reached = r; });
  const logging = spyOn(console, "error").mockImplementation(() => {});
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => { throw Error("continuation must reuse its conversation"); },
    continue: async turn => ({ ok: true, structured: true, target: turn.conversationId!, outcome: "held", operationId: turn.clientAttemptId }),
    observe: async () => ({ state: "running" }), stopRetryMs: 1, pollMs: 1, now: () => Date.now() + skew,
    stop: async () => {
      if (++stops === 3) reached();
      if (!recover) throw Error("owner relay conversation control refused");
    },
  };
  let done: ReturnType<typeof runClaimedRequestWithLeaseWorker> | undefined;
  try {
    done = runClaimedRequestWithLeaseWorker(paired, { ...contextRequest, chat: { key: `bounded-stop-${worker}` }, owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: 12 }, request_id: requestId, deadline_at: new Date(Date.now() + 1500).toISOString(),
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, { leaseWorker: worker, timeoutMs: 20, ownerPorts: ports });
    void done.then(() => { finished = true; });
    await refused;
    await new Promise<void>(r => setImmediate(r));
    expect(finished).toBe(false); expect(advertisedSlots(paired)[0]!.free).toBe(0);
    expect(chains.readConversations().find(row => row.id === previous.id)?.pendingCursor?.operationId).toBe(`relay-owner-${requestId}`);
    skew = OWNER_STOP_PENDING_LIMIT_MS + 1;
    while (!readRunLedger().runs.find(r => r.requestId === requestId)?.ownerTurn?.released) await Bun.sleep(1);
    expect(readRunLedger().runs.find(r => r.requestId === requestId)).toMatchObject({
      ownerTurn: { cancel: "interrupt", released: { reason: "stop_unconfirmed" }, diagnostic: { source: "hard-cap" } } });
    expect(readRunLedger().runs.find(r => r.requestId === requestId)!.ownerTurn!.confirmed).toBeUndefined();
    await completionReady;
    expect(finished).toBe(false);
    expect(runningCount(paired.id, "target_1")).toBe(0);
    expect(advertisedSlots(paired)[0]!.free).toBe(1);
    if (releaseFails) expect(refusedRelease).toBe(true);
    else {
      const releaseDeadline = Date.now() + 2000;
      while (chains.readConversations().find(row => row.id === previous.id)?.state === "running" && Date.now() < releaseDeadline) await Bun.sleep(1);
      const detached = chains.readConversations().find(row => row.id === previous.id)!;
      expect(detached).toMatchObject({ state: "broken", runningRequestId: null });
      expect(detached.pendingCursor).toBeUndefined();
    }
    releaseCompletion();
    expect(await done).toMatchObject({ outcome: "answered", answer: { action: "reply", text: expect.any(String) } });
    expect(finished).toBe(true);
    expect(completions).toHaveLength(1);
    expect(advertisedSlots(paired)[0]!.free).toBe(1);
    const held = readRunLedger().runs.find(r => r.requestId === requestId)!;
    expect(held).toMatchObject({ completionAccepted: true, ownerTurn: { released: { reason: "stop_unconfirmed" } } });
    expect(held.ownerTurn!.confirmed).toBeUndefined();
    expect(chains.readConversations().find(row => row.chatKey === `bounded-stop-${worker}`)).toMatchObject({ state: "broken", runningRequestId: null });
    expect(chains.readConversations().find(row => row.id === previous.id)?.pendingCursor).toBeUndefined();
    // Quarantine settles the execution promise and retains the unconfirmed
    // cutoff. No later sweep retries control or completes the request again.
    const before = stops;
    await sweepExternalRelayOrphans(ports);
    expect(stops).toBe(before);
    expect(readRunLedger().runs.find(r => r.requestId === requestId)).toMatchObject({ capacityReleased: true, ownerTurn: { quarantinedAt: expect.any(String) } });
    await sweepExternalRelayOrphans(ports);
    expect(completions).toHaveLength(1);
    const next = await runClaimedRequestWithLeaseWorker(paired, { ...contextRequest, request_id: `${requestId}-next`, chat: { key: `bounded-stop-${worker}` },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, { leaseWorker: worker,
      ownerPorts: { launch: async () => ({ status: 202, body: { conversationId: `conversation_next_${worker}`, initialMessage: "delivered" } }),
        observe: async () => ({ state: "ended", finalText: relayReply("Ready") }), stop: async () => { throw Error("unexpected stop"); } } });
    expect(next).toMatchObject({ outcome: "answered", answer: { text: "Ready" } });
    expect(stops).toBe(before);
  } finally {
    releaseCompletion(); recover = true; await done; releasing.mockRestore(); logging.mockRestore(); dropRun(requestId); await service.close();
  }
}, 15000);

for (const age of ["within", "past"] as const) test(`owner stop that stays unconfirmed ${age} its bound ${age === "past" ? "releases" : "keeps"} the target slot`, async () => {
  const relayStore = await import("./store");
  const { OWNER_STOP_PENDING_LIMIT_MS } = await import("./ownerRun");
  const { relayPollerStatus } = await import("./poller");
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete") || req.url?.endsWith("/send")) completions.push(
      req.url.endsWith("/send") ? { outcome: "answered", answer: { action: "reply", text: (body as { text: string }).text, reply_to: "m1" } } : body,
    );
    return { body: req.url?.endsWith("/send") ? cloneReceipt() : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const now = Date.parse("2026-10-22T16:00:00Z");
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const cancelledAt = new Date(now - OWNER_STOP_PENDING_LIMIT_MS + (age === "past" ? -1 : 60_000)).toISOString();
  const requestId = `unconfirmed-${age}`;
  const journal: unknown[][] = [];
  const logging = spyOn(console, "error").mockImplementation((...args) => { journal.push(args); });
  relayStore.updateRunLedger(ledger => ({ ...ledger, runs: [{ requestId, leaseId: "lease", relayId: paired.id, targetId: "target_1",
    childPid: null, childIdentity: null, ownerPid: 999999999, ownerIdentity: "gone", runDir: "", startedAt: "2026-10-22T15:00:00Z",
    conversationId: "conversation_unconfirmed", ownerTurn: { clientAttemptId: `relay-owner-${requestId}`, admissionComplete: true, cancel: "kill", cancelledAt,
      diagnostic: { source: "launch", message: "fixture launch failed" } } }] }));
  let stops = 0, recover = false;
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => { throw Error("must not launch"); },
    observe: async () => ({ state: "running", firstMessagePending: true }),
    stop: async () => { stops++; if (!recover) throw Error("owner relay conversation control refused"); },
    noExecution: async () => false, stopRetryMs: 1, now: () => now,
  };
  try {
    await sweepExternalRelayOrphans(ports);
    expect(stops).toBe(3);
    const row = readRunLedger().runs.find(r => r.requestId === requestId);
    if (age === "within") {
      expect(advertisedSlots(paired)[0]!.free).toBe(0);
      expect(row?.capacityReleased).toBeUndefined(); expect(row?.ownerTurn?.released).toBeUndefined();
      expect(JSON.stringify(journal)).toContain("stop remains pending");
    } else {
      expect(advertisedSlots(paired)[0]!.free).toBe(1);
      expect(row).toMatchObject({ ownerTurn: { cancel: "kill", diagnostic: { message: "fixture launch failed" },
        released: { reason: "stop_unconfirmed", at: new Date(now).toISOString() } } });
      expect(row?.capacityReleased).toBe(true); expect(row?.ownerTurn?.confirmed).toBeUndefined();
      expect(row?.ownerTurn?.quarantinedAt).toBe(new Date(now).toISOString());
      expect(JSON.stringify(journal)).toContain("ALARM:");
      expect(relayPollerStatus(paired.id).alarm).toBe("owner_stop_quarantined");
      await sweepExternalRelayOrphans(ports);
      expect(stops).toBe(3); expect(completions).toEqual([]);
      expect(readRunLedger().runs.find(r => r.requestId === requestId)?.ownerTurn?.released?.at).toBe(new Date(now).toISOString());
      recover = true;
      await sweepExternalRelayOrphans(ports);
      expect(stops).toBe(3); expect(completions).toEqual([]);
    }
  } finally {
    logging.mockRestore(); clock.mockRestore(); dropRun(requestId); await service.close();
  }
});

for (const worker of [false, true])
for (const state of ["confirmed", "unconfirmed", "undiagnosed", "paused", "disabled", "removed", "unbound"] as const)
test(`owner failure delivery checks durable authority (${state}, worker=${worker})`, async () => {
  const { InlineRelayLeaseTransport } = await import("./relayLeaseTransport");
  const { ownerRelayAuthorized } = await import("./ownerAuthority");
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  if (state === "paused") paired.paused = true;
  if (state === "disabled") paired.targets[0]!.enabled = false;
  if (state === "removed") paired.targets = [];
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const requestId = "failure-authority";
  reserveRun({ requestId, relayId: paired.id, targetId: "target_1", leaseId: "fixture", childPid: null, childIdentity: null,
    ownerPid: process.pid, ownerIdentity: null, runDir: "", startedAt: "2026-01-01T00:00:00Z",
    ownerTurn: { clientAttemptId: "fixture", cancel: "interrupt", ...(state !== "unconfirmed" ? { confirmed: true } : {}),
      ...(state !== "undiagnosed" ? { diagnostic: { source: "exception", message: "fixture launch failure" } } : {}) } });
  const Transport = worker ? RelayLeaseTransport : InlineRelayLeaseTransport;
  const transport = new Transport(paired, state === "unbound" ? "another-request" : requestId, "target_1", "fixture", 10000, () => {}, null);
  try {
    await transport.ready;
    expect(ownerRelayAuthorized(paired.id, "target_1", requestId)).toBe(false);
    const result = await transport.complete({ lease_id: "fixture", outcome: "answered", duration_ms: 0,
      answer: { action: "reply", text: "The agent failed. Retry.", reply_to: "m1" } }, Date.now() + 5000, 4000, "failure");
    expect(result.body).toMatchObject(state === "confirmed" ? { outcome: "answered" } : { outcome: "failed", reason: "cancelled" });
    expect(completions).toHaveLength(1);
    if (state !== "confirmed") expect(completions[0]).not.toHaveProperty("answer");
  } finally { await transport.close(); dropRun(requestId); await service.close(); }
});

for (const language of ["en", "uk"] as const) test(`owner ${language} failure reply excludes interrupted answer parts`, async () => {
  const { relayAnswerOp } = await import("./ownerAnswer");
  let uploads = 0;
  const service = await startTestRelay(req => { if (req.method === "PUT") uploads++; return { body: { status: "ok" } }; });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const request = richRequest(true); request.request_id = `owner-failure-parts-${language}`;
  request.input.requester = { key: "u1", is_owner: true, is_admin: true, is_anonymous_admin: false, can_delete_messages: true, can_restrict_members: true };
  request.input.conversation[0]!.text = language === "uk" ? "Виконай запит" : "Complete the request";
  const file = path.join(process.env.HOME!, "handoff", "interrupted-report.md");
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "# Interrupted report");
  const conversationId = `conversation_failure_parts_${language}`;
  const { Database } = await import("bun:sqlite");
  const settingsFile = path.join(process.env.LLV_STATE_DIR!, "telegram", "bot.sqlite");
  const hadDatabase = fs.existsSync(settingsFile);
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const settings = new Database(settingsFile);
  const hadSettings = !!settings.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
  const priorRoots = hadSettings ? settings.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'document_roots'").get() : null;
  let stagingError: unknown;
  try {
    // Earlier cases can leave an intentionally partial bot database. Own the
    // setting this attachment fixture needs, then restore exactly that state.
    settings.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)");
    settings.query("INSERT OR REPLACE INTO settings (key, value) VALUES ('document_roots', ?)").run(JSON.stringify([path.dirname(file)]));
    const result = await runClaimedRequest(paired, request, undefined, { ownerPorts: {
      launch: async () => ({ status: 202, body: { conversationId } }),
      observe: async () => {
        try { expect(await relayAnswerOp(conversationId, { format: "rich_markdown", buttons: [[{ text: "Staged", url: "https://example.test/report" }]],
          attachments: [{ path: file, kind: "document", caption: "Interrupted report" }] })).toMatchObject({ attachments: [expect.anything()] }); }
        catch (error) { stagingError = error; }
        return { state: "failed", failure: { kind: "host-died", detail: "fixture turn ended unexpectedly" } };
      }, stop: async () => {},
    } });
    if (stagingError) throw stagingError;
    expect(result).toMatchObject({ outcome: "answered", answer: { format: "plain", buttons: [], text: language === "uk" ? "Не вдалося завершити запит. Спробуйте ще раз." : "Your request could not be completed. Please try again." } });
    if (result?.outcome === "answered") {
      expect(result.answer.attachments ?? []).toEqual([]);
      expect(result.answer.mentions ?? []).toEqual([]);
    }
    expect(uploads).toBe(0);
  } finally {
    try {
      if (!hadSettings) settings.exec("DROP TABLE settings");
      else if (priorRoots) settings.query("INSERT OR REPLACE INTO settings (key, value) VALUES ('document_roots', ?)").run(priorRoots.value);
      else settings.query("DELETE FROM settings WHERE key = 'document_roots'").run();
    } finally {
      settings.close();
      if (!hadDatabase) fs.rmSync(settingsFile, { force: true });
      fs.rmSync(file, { force: true }); await service.close();
    }
  }
});

for (const admission of ["failed_receipt", "lost_response"] as const) test(`owner ${admission} keeps custody until host control confirms`, async () => {
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  let stops = 0, recover = false, finished = false;
  let reached!: () => void;
  const refused = new Promise<void>(r => { reached = r; });
  const conversationId = `conversation_${admission}`;
  const ports = {
    launch: async () => admission === "lost_response" ? { status: 202, body: {} }
      : { status: 503, body: { conversationId } },
    observe: async () => ({ state: "failed" as const, conversationId,
      failure: { kind: "launch-failed" as const, detail: "receipt failed before cleanup was confirmed" } }),
    // The recovered conversation is bound after the first three refusals,
    // before the next control attempt starts.
    stop: async () => { if (++stops === 4) reached(); if (!recover) throw Error("control receipt pending"); }, stopRetryMs: 1,
  };
  let done: ReturnType<typeof runClaimedRequest> | undefined;
  try {
    done = runClaimedRequest(paired, { ...contextRequest, request_id: admission,
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, { ownerPorts: ports });
    void done.then(() => { finished = true; });
    await refused;
    expect(finished).toBe(false);
    expect(readRunLedger().runs[0]).toMatchObject({ conversationId, ownerTurn: { cancel: "kill", admissionComplete: true } });
    expect(readAnswerRecord(paired.id, "target_1", admission)?.conversationId).toBe(conversationId);
    expect(readRunLedger().runs[0]!.ownerTurn!.confirmed).not.toBe(true);
    expect(advertisedSlots(paired)[0]!.free).toBe(0);
    expect(readAnswerRecord(paired.id, "target_1", admission)).toMatchObject({ state: "running", diagnostic: { source: "launch" } });
    await sweepExternalRelayOrphans(ports);
    expect(completions).toEqual([]);
    expect(finished).toBe(false);
    recover = true;
    expect(await done).toMatchObject({ outcome: "answered" });
    expect(stops).toBeGreaterThan(3); expect(readRunLedger().runs).toEqual([]);
  } finally { recover = true; await done; await service.close(); }
});

test.each(["negotiated", "legacy", "locally refused"] as const)("owner Markdown at completion with a query and a port (%s)", async mode => {
  const { relayAnswerOp } = await import("./ownerAnswer");
  const url = "https://example.blog/?p=12345";
  const index = "https://example.test:8443";
  const markdown = `**Reading list**\n\n- [Open the post](${url})\n- *Read next* at [the index](${index})`;
  const plain = `Reading list\n\n- Open the post ${url}\n- Read next at the index ${index}`;
  const rich = mode !== "legacy";
  const guide = richRequest().input.format!;
  const request = { ...contextRequest, request_id: `owner_markdown_${mode.replace(" ", "_")}`,
    answer: { ...contextRequest.answer, max_chars: rich ? 32_000 : 4000 },
    ...(rich ? { features: ["relay_rich_messages"] } : {}),
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true },
      ...(rich ? { format: { ...guide, max_blocks: mode === "locally refused" ? 1 : guide.max_blocks } } : {}) },
  };
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const conversationId = "conversation_owner_markdown_fixture";
  try {
    const result = await runClaimedRequest(paired, request, undefined, { ownerPorts: {
      launch: async () => ({ status: 202, body: { conversationId, initialMessage: "delivered" } }),
      observe: async () => {
        if (rich) expect(await relayAnswerOp(conversationId, { text: markdown, format: "rich_markdown" }))
          .toMatchObject({ format: "rich_markdown" });
        return { state: "ended", finalText: "I will prepare the reading list.\n" + relayReply(rich ? "Draft transcript answer" : markdown) };
      },
      stop: async () => { throw new Error("a settled reply needs no cancellation"); },
      pollMs: 1,
    } });
    const format: ExternalRelayAnswer["format"] = rich ? mode === "negotiated" ? "rich_markdown" : "plain" : undefined;
    const expected = {
      action: "reply", reply_to: request.input.respond_to,
      text: mode === "negotiated" ? markdown : plain,
      ...(format === undefined ? {} : { format }),
    };
    expect(result).toMatchObject({ outcome: "answered", answer: expected });
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ outcome: "answered", answer: expected });
    const record = readAnswerRecord(paired.id, request.target_id, request.request_id);
    expect(record).toMatchObject({ delivery: "accepted", answer: expected });
    expect(record?.answer?.format).toBe(format);
    expect(record?.drops ?? []).toEqual(mode === "locally refused" ? [{ part: "text", reason: "blocks" }] : []);
    expect(record?.completionRefusals).toBeUndefined();
  } finally { await service.close(); }
});

test("owner credentials, host paths and key material never reach completion, answer records or diagnostics", async () => {
  const { rotateOperatorSpawnCapability } = await import("@/lib/agent/operatorCapability");
  const control = rotateOperatorSpawnCapability();
  const spawn = randomBytes(32).toString("base64url");
  const completions: unknown[] = [], diagnostics: unknown[][] = [];
  const service = await startTestRelay((req, body) => { if (req.url?.endsWith("/complete")) completions.push(body); return { body: { status: "ok" } }; });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.credential = randomBytes(32).toString("base64url");
  updateRelayStore(s => ({ ...s, relays: [paired] }));
  const paths = ["/srv/review-fixture/private-note.txt", "~/private-note.txt", "~/private-fixture/nested/secret-notes.md", "file:///srv/private-note.txt", String.raw`C:\fixture\private.txt`, String.raw`\\fixture-host\share\private.txt`];
  const material = "fixture-private-material";
  const pgpMaterial = "fixture-pgp-private-material";
  const value = ["fixture", "host", "credential", "value"].join("-");
  const json = JSON.stringify({ password: value, api_key: value });
  const finalText = ["Done", json, JSON.stringify({ detail: json }), paired.credential, control, spawn, ...paths, "-----BEGIN PRIVATE KEY-----", material, "-----END PRIVATE KEY-----",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----", pgpMaterial, "-----END PGP PRIVATE KEY BLOCK-----"].join("\n");
  const oldError = console.error;
  console.error = (...args) => { diagnostics.push(args); };
  try {
    const outcome = await runClaimedRequest(paired, { ...contextRequest, request_id: "owner_scrubbed",
      answer: { ...contextRequest.answer, max_chars: 32000 },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      ownerPorts: { launch: async () => ({ status: 202, body: { conversationId: "conversation_scrubbed" } }), observe: async () => ({ state: "ended", finalText: relayReply(finalText) }), stop: async () => {} },
    });
    expect(outcome).toMatchObject({ outcome: "answered", answer: { text: expect.stringContaining("Done") } });
    const record = readAnswerRecord(paired.id, "target_1", "owner_scrubbed");
    expect(completions).toHaveLength(1);
    expect(record?.answer?.text).toContain("Done");
    for (const surface of [completions, record, diagnostics]) for (const secret of [value, paired.credential, control, spawn, ...paths, material, pgpMaterial]) expect(JSON.stringify(surface)).not.toContain(JSON.stringify(secret).slice(1, -1));
    for (const surface of [completions, record, diagnostics]) for (const component of ["private-fixture", "nested", "secret-notes.md"])
      expect(JSON.stringify(surface)).not.toContain(component);
    const encoded = Array.from(paired.credential, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const encodedOutcome = await runClaimedRequest(paired, { ...contextRequest, request_id: "owner_encoded",
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      ownerPorts: { launch: async () => ({ status: 202, body: { conversationId: "conversation_encoded" } }),
        observe: async () => ({ state: "ended", finalText: relayReply(`{"detail":"${encoded}"}`) }), stop: async () => {} },
    });
    expect(encodedOutcome).toMatchObject({ outcome: "answered", answer: { text: "[redacted]" } });
    expect(completions[1]).toMatchObject({ answer: { text: "[redacted]" } });
    expect(readAnswerRecord(paired.id, "target_1", "owner_encoded")?.answer?.text).toBe("[redacted]");
    let partial = control.slice(0, 42) + `\\u${control.charCodeAt(42).toString(16).padStart(4, "0")}`;
    for (let depth = 0; depth < 3; depth++) {
      partial = JSON.stringify({ detail: partial });
      const id = `owner_partial_${depth}`;
      const result = await runClaimedRequest(paired, { ...contextRequest, request_id: id,
        input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
        ownerPorts: { launch: async () => ({ status: 202, body: { conversationId: "conversation_partial" } }),
          observe: async () => ({ state: "ended", finalText: relayReply(partial) }), stop: async () => {} },
      });
      expect(result).toMatchObject({ outcome: "answered", answer: { text: "[redacted]" } });
      expect(completions.at(-1)).toMatchObject({ answer: { text: "[redacted]" } });
      expect(readAnswerRecord(paired.id, "target_1", id)?.answer?.text).toBe("[redacted]");
      expect(JSON.stringify([completions, readAnswerRecord(paired.id, "target_1", id), diagnostics])).not.toContain(control.slice(0, 42));
    }
    for (const [kind, opaque] of [["home", "q".repeat(36) + ["", "home", "a"].join("-")],
      ["vendor", "q".repeat(27) + ["", "sk", "r".repeat(12)].join("-")],
      ["encoded", "%71" + "q".repeat(26) + ["", "sk", "r".repeat(12)].join("-")]] as const) {
      const id = `owner_opaque_${kind}`;
      const opaqueOutcome = await runClaimedRequest(paired, { ...contextRequest, request_id: id,
        answer: { ...contextRequest.answer, max_chars: 32000 },
        input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
        ownerPorts: { launch: async () => ({ status: 202, body: { conversationId: "conversation_opaque" } }),
          observe: async () => ({ state: "ended", finalText: relayReply(JSON.stringify({ detail: opaque })) }), stop: async () => {} },
      });
      const opaqueRecord = readAnswerRecord(paired.id, "target_1", id);
      expect(opaqueOutcome).toMatchObject({ outcome: "answered" });
      expect(opaqueRecord?.answer?.text).toContain("[redacted]");
      expect(JSON.stringify([opaqueOutcome, opaqueRecord, completions])).not.toContain(opaque.slice(0, 27));
    }
    let diagnosticStops = 0;
    await runClaimedRequest(paired, { ...contextRequest, request_id: "owner_safe_diagnostic",
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } }, undefined, {
      timeoutMs: 10, ownerPorts: { launch: async () => ({ status: 202, body: { conversationId: "conversation_diag" } }),
        observe: async () => ({ state: "running" }), stop: async () => { if (++diagnosticStops <= 3) throw Error(finalText); }, stopRetryMs: 1, pollMs: 1 },
    });
    for (const secret of [value, paired.credential, control, spawn, ...paths, material, pgpMaterial]) expect(JSON.stringify(diagnostics)).not.toContain(JSON.stringify(secret).slice(1, -1));
    const { dropRun } = await import("./store"); dropRun("owner_safe_diagnostic");
  } finally { console.error = oldError; await service.close(); }
});

for (const retry of [false, true]) test(`owner completion rechecks cutoff after DNS resolution${retry ? " on retry" : ""}`, async () => {
  const completions: unknown[] = [];
  const server = await startTestRelay((_req, body) => {
    completions.push(body);
    return retry && completions.length === 1 ? { drop: true } : { body: { status: "ok" } };
  });
  let reached!: () => void, release!: () => void;
  const resolving = new Promise<void>(r => { reached = r; });
  const held = new Promise<void>(r => { release = r; });
  let attempts = 0, allowed = true;
  const lookup = spyOn(dns, "lookup").mockImplementation((async () => {
    if (++attempts === (retry ? 2 : 1)) { reached(); await held; }
    return [{ address: "127.0.0.1", family: 4 }];
  }) as unknown as typeof dns.lookup);
  try {
    const paired = relay(`${server.origin.replace("127.0.0.1", "relay-fixture.test")}/v1`);
    const done = completeRelayRequest(paired, "owner_dns_fixture", {
      lease_id: "lease_fixture", outcome: "answered", duration_ms: 0, answer: { action: "reply", text: "Late owner reply", reply_to: null },
    }, () => Date.now() + 45000, () => allowed);
    await resolving; allowed = false; release();
    expect(await done).toMatchObject({ body: { outcome: "failed", reason: "cancelled" }, delivery: "accepted" });
    expect(completions.at(-1)).toMatchObject({ outcome: "failed", reason: "cancelled" });
    expect(completions).toHaveLength(retry ? 2 : 1);
  } finally { release(); lookup.mockRestore(); await server.close(); }
});


test("negotiated rich completion preserves the guide, schema, table and URL button", async () => {
  const { richRequest } = await import("./rich.fixture");
  const request = richRequest(); request.request_id = "rq_rich_roundtrip";
  const text = "# Report\n\n| A | B |\n|---|---|\n| x | y |\n\n" + "x".repeat(5000);
  const buttons = [[{ text: "Open", url: "https://example.com/report" }]];
  const captures: unknown[] = [];
  const server = await startTestRelay((req, body) => { if (req.url?.endsWith("/complete")) captures.push(body); return { body: { status: "ok" } }; });
  const paired = relay(`${server.origin}/v1`);
  const fake = stub(`const a=process.argv.slice(2); const prompt=await Bun.stdin.text();
    const schema=JSON.parse(await Bun.file(a[a.indexOf('--output-schema')+1]).text());
    if (!prompt.includes('<format>') || !prompt.includes(${JSON.stringify(JSON.stringify(request.input.format))}) || !schema.properties.format || !schema.properties.buttons) process.exit(2);
    await Bun.write(a[a.indexOf('--output-last-message')+1], JSON.stringify(${JSON.stringify({action:"reply",text,reply_to:"m1",format:"rich_markdown",buttons})}));`);
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: fake });
    expect(result).toMatchObject({ outcome: "answered", answer: { text, format: "rich_markdown", buttons } });
    expect(captures).toEqual([result]);
  } finally { await server.close(); }
});

test("v2 invalid_format downgrades once while legacy completion retries stay unchanged", async () => {
  const bodies: unknown[] = [];
  const server = await startTestRelay((_req, body) => {
    bodies.push(body);
    return bodies.length === 1 ? { status: 422, body: { error: { code: "invalid_format" } } } : { body: {} };
  });
  try {
    const result = await completeRelayRequest(relay(`${server.origin}/v1`), "rq_rich_downgrade", { lease_id: sampleRequest.lease_id, outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "# Short", reply_to: null, format: "rich_markdown", buttons: [] } }, () => Date.now() + 5000);
    expect(result.delivery).toBe("accepted");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ answer: { format: "plain", text: "# Short" } });
  } finally { await server.close(); }
});
test("invalid_format sends a precise notice for an over-cap rich answer",async()=>{
  const bodies:{answer?:Record<string,unknown>;outcome?:string}[]=[];
  const server=await startTestRelay((_req,body)=>{bodies.push(body as typeof bodies[number]);return bodies.length===1?{status:422,body:{error:{code:"invalid_format"}}}:{body:{}};});
  try {
    const result=await completeRelayRequest(relay(`${server.origin}/v1`),"rq_oversized_plain_fallback",{
      lease_id:sampleRequest.lease_id,outcome:"answered",duration_ms:1,
      answer:{action:"reply",text:"я".repeat(7200),reply_to:null,format:"rich_markdown",buttons:[]},
    },()=>Date.now()+5000);
    expect(result).toMatchObject({delivery:"accepted",tooLong:true,body:{outcome:"answered",answer:{text:"The answer was too long to deliver after the service refused its original format. Please request a shorter answer."}}});
    expect(bodies[1]).toEqual(result.body);
  }finally{await server.close();}
});


for (const leaseWorker of [false, true]) test(`long rich refusal is recorded and delivers a length notice (worker=${leaseWorker})`, async () => {
  const { richRequest } = await import("./rich.fixture");
  const request = richRequest(); request.request_id = `long_refusal_${leaseWorker}`;
  const text = "я".repeat(7200);
  const completions: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(() => {});
  const service = await startTestRelay((req, body) => {
    if (!req.url?.endsWith("/complete")) return { body: {} };
    completions.push(body);
    return completions.length === 1 ? { status: 422, body: { error: { code: "invalid_format", reason: "rich_limit_exceeded", message: "private parser input" } } } : { body: {} };
  });
  const paired = relay(`${service.origin}/v1`);
  const command = stub(`const a=process.argv.slice(2); await Bun.stdin.text();
    await Bun.write(a[a.indexOf('--output-last-message')+1], JSON.stringify(${JSON.stringify({action:"reply",text,reply_to:"m1",format:"rich_markdown",buttons:[]})}));`);
  try {
    const result = await runClaimedRequestWithLeaseWorker(paired, request, undefined, { command, leaseWorker });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "The answer was too long to deliver after the service refused its original format. Please request a shorter answer." } });
    expect(completions).toHaveLength(2);
    const record = readAnswerRecord(paired.id, request.target_id, request.request_id);
    expect(record).toMatchObject({ outcome: "failure_notice", delivery: "accepted", answer: { text },
      drops: [{ part: "answer", reason: "rich_limit_exceeded" }],
      completionRefusals: [{ status: 422, code: "invalid_format", reason: "rich_limit_exceeded" }] });
    expect(log.mock.calls).toContainEqual(["External relay completion refused", { request: request.request_id.slice(0, 8), status: 422, code: "invalid_format", reason: "rich_limit_exceeded" }]);
    expect(JSON.stringify(record?.completionRefusals)).not.toContain("private parser input");
  } finally { log.mockRestore(); await service.close(); }
});

test("attachment readiness fallback preserves long rich text and URL buttons", async () => {
  const bodies: { answer?: Record<string, unknown> }[] = [];
  const server = await startTestRelay((_req, body) => {
    bodies.push(body as typeof bodies[number]);
    return bodies.length === 1 ? { status: 422, body: { error: { code: "attachment_not_ready" } } } : { body: {} };
  });
  const buttons = [[{ text: "Open", url: "https://example.com/" }]];
  try {
    const result = await completeRelayRequest(relay(`${server.origin}/v1`), "rq_attachment_downgrade", {
      lease_id: sampleRequest.lease_id, outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "# Report\n\n" + "x".repeat(5000), reply_to: null, format: "rich_markdown", buttons, attachments: [{ attachment_id: "a0-fixture", kind: "document" }] },
    }, () => Date.now() + 5000);
    expect(result.delivery).toBe("accepted");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.answer).toMatchObject({ format: "rich_markdown", buttons, text: bodies[0]?.answer?.text });
    expect(bodies[1]?.answer?.attachments ?? []).toEqual([]);
  } finally { await server.close(); }
});

test("already_completed conflict refuses a changed completion body", async () => {
  const bodies: unknown[] = [];
  const server = await startTestRelay((_req, body) => {
    bodies.push(body);
    return { status: 409, body: { error: { code: "already_completed" } } };
  });
  try {
    const result = await completeRelayRequest(relay(`${server.origin}/v1`), "rq_changed_completion", {
      lease_id: sampleRequest.lease_id, outcome: "answered", duration_ms: 1,
      answer: { action: "reply", text: "changed body", reply_to: null, format: "rich_markdown", buttons: [] },
    }, () => Date.now() + 5000);
    expect(result).toMatchObject({ delivery: "refused", body: { outcome: "failed", reason: "invalid_answer" } });
    expect(bodies).toHaveLength(1);
  } finally { await server.close(); }
});
test("the identical rich completion is accepted after a lost acknowledgement",async()=>{
  const bodies:unknown[]=[];
  const server=await startTestRelay((_req,body)=>{bodies.push(body);return bodies.length===1?{drop:true}:{body:{}};});
  const completion={lease_id:sampleRequest.lease_id,outcome:"answered" as const,duration_ms:1,
    answer:{action:"reply" as const,text:"# Same",reply_to:null,format:"rich_markdown" as const,buttons:[]}};
  try {
    const result=await completeRelayRequest(relay(`${server.origin}/v1`),"rq_identical_rich",completion,()=>Date.now()+5000);
    expect(result.delivery).toBe("accepted");expect(bodies).toHaveLength(2);expect(bodies[1]).toEqual(bodies[0]);
  } finally {await server.close();}
});


test.each(["ok","lease_lost","refused","media_only_refused","outside","ignore"])("negotiated generated attachment crosses runner and upload (%s)", async mode => {
  const { richRequest } = await import("./rich.fixture");
  const sharp = (await import("sharp")).default;
  const bytes = await sharp({create:{width:2,height:2,channels:3,background:"red"}}).png().toBuffer();
  const request=richRequest(true); request.request_id=`rq_image_${mode}`;
  const sent: unknown[]=[]; let puts=0;
  const server=await startTestRelay((req,body)=>{
    if(req.method==="PUT") {
      puts++;
      expect(body).toEqual(bytes);
      expect(req.headers["delegatus-relay-lease"]).toBe(request.lease_id);
      if(mode==="lease_lost") return {status:409,body:{error:{code:"lease_lost"}}};
      if(mode.includes("refused")) return {status:415,body:{error:{code:"unsupported_media_type"}}};
      return {status:201,body:{attachment_id:req.url!.split("/").at(-1),mime_type:"image/png",filename:"exec-1.png",sha256:req.headers["delegatus-relay-sha256"],byte_size:bytes.length,expires_at:new Date(Date.now()+60_000).toISOString()}};
    }
    if(req.url?.endsWith("/complete")) sent.push(body);
    return {body:{status:"ok"}};
  });
  let seenRunDir="";
  const marker=path.join(root,`image-home-${mode}`);
  const command=stub(`import fs from 'node:fs'; import path from 'node:path';
    const a=process.argv.slice(2),out=a[a.indexOf('--output-last-message')+1];
    await Bun.stdin.text();
    const dir=path.join(process.env.CODEX_HOME,'generated_images','thread_image');fs.mkdirSync(dir,{recursive:true});
    const file=path.join(dir,'exec-1.png');fs.writeFileSync(file,Buffer.from(${JSON.stringify(bytes.toString("base64"))},'base64'));
    await Bun.write(${JSON.stringify(marker)},path.dirname(out));
    console.log(JSON.stringify({type:'thread.started',thread_id:'thread_image'}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'image_generation_call'}}));
    await Bun.write(out,JSON.stringify({action:${JSON.stringify(mode==="ignore"?"ignore":"reply")},text:${JSON.stringify(mode==="media_only_refused"?"":"Picture")},reply_to:'m1',format:'plain',buttons:[],attachments:[{path:${mode==="outside"?JSON.stringify(path.join(root,"outside.png")):"file"},kind:'photo',caption:''}]}));`);
  const paired=relay(`${server.origin}/v1`);
  try {
    const result=await runClaimedRequestWithLeaseWorker(paired,request,undefined,{command,leaseWorker:mode==="ok"});
    seenRunDir=fs.readFileSync(marker,"utf8");
    if(mode==="lease_lost") {expect(result).toBeNull();expect(sent).toEqual([]);}
    else if(mode==="media_only_refused") expect(result).toMatchObject({outcome:"failed",reason:"invalid_answer"});
    else if(mode==="ignore") expect(result).toMatchObject({outcome:"answered",answer:{action:"ignore",text:"",format:"plain",buttons:[]}});
    else if(mode==="refused") expect(result).toMatchObject({outcome:"failed",reason:"invalid_answer"});
    else if(mode==="outside") {expect(result).toMatchObject({outcome:"answered"});expect(result && "answer" in result ? result.answer.attachments??[]:[]).toEqual([]);}
    else {expect(result).toMatchObject({outcome:"answered",answer:{attachments:[{kind:"photo",caption:""}]}});}
    expect(puts).toBe(mode==="outside" || mode==="ignore"?0:1);
    expect(fs.existsSync(seenRunDir)).toBe(false);
    const record=readAnswerRecord(paired.id,request.target_id,request.request_id);
    expect(record).toHaveProperty("features",request.features);
    expect(JSON.stringify(record)).not.toContain(seenRunDir);
    if(mode==="ok") {
      expect(sent).toEqual([result]);
      expect(record).toMatchObject({delivery:"accepted",drops:[],answer:{attachments:[{kind:"photo",caption:""}]}});
    }
    if(mode==="outside") expect(record).toHaveProperty("drops",[{part:"attachment",index:0,reason:"outside_run"}]);
    if(mode.includes("refused")) expect(record).toHaveProperty("drops",[{part:"attachment",reason:"unsupported_media_type"},...(mode==="refused"?[{part:"answer",reason:"attachment_not_ready"}]:[])]);
  } finally {await server.close();}
});


test.each([["claude",false,false],["codex",false,false],["codex",true,false],["claude",false,true]] as const)("owner %s returns rich text, buttons and a document through the real MCP binding (lease loss=%s, relay_answer text=%s)", async (engine, leaseLost, composed)=>{
  const { richRequest }=await import("./rich.fixture");
  const { recordOwnerRelayHandoffOutcome } = await import("./ownerAuthority");
  const { viewerMcpBindings, productionDomainDependencies }=await import("@/lib/mcp/bindings");
  const ownerHome=fs.mkdtempSync(path.join("/tmp","relay-rich-owner-"));
  const handoff=path.join(ownerHome,"handoff");
  fs.mkdirSync(handoff); let file=path.join(handoff,"report.md");fs.writeFileSync(file,"# Report");
  const oldHome=process.env.HOME, oldState=process.env.LLV_STATE_DIR; process.env.HOME=ownerHome; process.env.LLV_STATE_DIR=path.join(ownerHome,"state");
  const request=richRequest(true);request.request_id=`rq_owner_rich_${engine}_${leaseLost}_${composed}`;
  request.input.requester={key:"u1",is_owner:true,is_admin:true,is_anonymous_admin:false,can_delete_messages:true,can_restrict_members:true};
  if (leaseLost) request.owner_delivery={chat_id:-1000000000101,reply_to_message_id:51,message_thread_id:null};
  const events:string[]=[], lateSends:unknown[]=[];
  const server=await startTestRelay((req,body)=>{
    if(req.method==="PUT") {events.push("upload");return leaseLost ? {status:409,body:{error:{code:"lease_lost"}}} : {status:201,body:{attachment_id:req.url!.split("/").at(-1),mime_type:"text/markdown",filename:"report.md",byte_size:8,sha256:req.headers["delegatus-relay-sha256"],expires_at:new Date(Date.now()+60_000).toISOString()}};}
    if(req.url?.endsWith("/complete"))events.push("complete");
    if(req.url?.endsWith("/send")){events.push("send");lateSends.push(body);return {body:cloneReceipt()};}
    return {body:{status:"ok"}};
  });
  const paired=relay(`${server.origin}/v1`);paired.targets[0]={...paired.targets[0]!,ownerTier:true,engine};
  updateRelayStore(s=>({...s,relays:[paired]}));
  const conversationId=`conversation_owner_rich_${engine}_${composed}`;
  const binding=(via?:{deputy:string},kind="agent")=>viewerMcpBindings(undefined,{get:async()=>({}),post:async()=>({})},{...productionDomainDependencies,callerAttribution:()=>({kind,conversationId,role:null,...(via?{via}:{})})} as never);
  const own=binding();let observedError:unknown;
  const text=composed ? "# Report\n\nThe chat reply cites its [source](https://example.com/source) inline.\n\n" +
    "The group can review the details in the report. ".repeat(6).trimEnd() : leaseLost ? "Owner reply" : ("# Report\n\n"+"Long report. ".repeat(500)).trimEnd();
  // With relay_answer text, the last message stays in the session.
  const lastMessage=composed ? "Answered in the chat.\n\nSources:\n- [Source](https://example.com/source)" : text;
  try {
    const result=await runClaimedRequest(paired,request,undefined,{timeoutMs:10000,ownerPorts:{
      launch:async body=>{
        expect(body.prompt).toContain("<format>");
        expect(body.prompt).toContain(JSON.stringify(handoff));
        const runDir=readRunLedger().runs.find(row=>row.requestId===request.request_id)!.runDir;
        const outputDir=path.join(runDir,"outbox");
        expect(body.prompt).toContain(JSON.stringify(outputDir));
        if(composed) {
          file=path.join(outputDir,"report.md");
          fs.writeFileSync(file,"# Report");
        }
        return {status:202,body:{conversationId}};
      },
      observe:async()=>{
        try{
          await expect(binding({deputy:"seat"}).relay_answer({format:"rich_markdown"})).rejects.toMatchObject({details:{code:"relay_answer_unavailable"}});
          await expect(binding(undefined,"voice-gateway").relay_answer({format:"rich_markdown"})).rejects.toMatchObject({details:{code:"relay_answer_unavailable"}});
          if (composed) expect(await recordOwnerRelayHandoffOutcome(conversationId, { status: "accepted", project: null, code: null })).toBe(true);
          await own.relay_answer({...(composed?{text}:{}),format:"rich_markdown",mentions:[{author_key:"u1",offset:2,length:6}],buttons:[[{text:"Open",url:"https://example.com/report"}]],attachments:[{path:file,kind:"document",caption:"Report"}]});
        }catch(error){observedError=error;}
        return {state:"ended",finalText:composed ? "I will draft a response.\n" + relayReply(lastMessage) : relayReply(lastMessage)};
      },stop:async()=>{},pollMs:1}});
    if(observedError)throw observedError;
    if (leaseLost) {
      expect(result).toBeNull();
      expect(readAnswerRecord(paired.id, request.target_id, request.request_id)).toMatchObject({
        state: "finished", outcome: "lease_lost", delivery: null, finishedAt: expect.any(String) });
      await expect(runClaimedRequest(paired,request,undefined,{timeoutMs:10000,ownerPorts:{
        launch:async()=>{throw new Error("duplicate owner execution")},observe:async()=>({state:"failed"}),stop:async()=>{},
      }})).resolves.toBeNull();
      expect(events).toEqual(["upload"]);
      expect(lateSends).toEqual([]);
    } else {
      expect(result).toMatchObject({outcome:"answered",answer:{text,format:"rich_markdown",mentions:[{author_key:"u1",offset:2,length:6}],buttons:[[{text:"Open"}]],attachments:[{kind:"document",caption:"Report"}]}});
      expect(events).toEqual(["upload","complete"]);
    }
    await expect(own.relay_answer({format:"plain"})).rejects.toMatchObject({details:{code:"relay_answer_unavailable"}});
  }finally{await server.close(); if(oldHome===undefined)delete process.env.HOME;else process.env.HOME=oldHome; if(oldState===undefined)delete process.env.LLV_STATE_DIR;else process.env.LLV_STATE_DIR=oldState;fs.rmSync(ownerHome,{recursive:true,force:true});}
});


test("negotiated tool rounds reject plain over the cap and preserve their rich answer parts", async()=>{
  const {richRequest}=await import("./rich.fixture");
  const request=richRequest();request.input.tools=x1Request("member").input.tools;
  const rich=await runLoopCase({request,plan:`return round===1?{action:'call',text:'',reply_to:null,format:'plain',buttons:[],calls:[call('search_docs',{query:'x'})]}:{action:'reply',text:'# Result\\n\\n'+'Long text. '.repeat(500),reply_to:'m1',format:'rich_markdown',buttons:[[{text:'Open',url:'https://example.com/'}]]};`});
  expect(rich.completion).toMatchObject({outcome:"answered",answer:{format:"rich_markdown",buttons:[[{text:"Open"}]]}});
  expect(rich.rounds).toHaveLength(2);
  for(const round of rich.rounds) {expect(round.prompt).toContain("<format>");expect(round.schema.properties).toHaveProperty("format");}
  const plain=richRequest();plain.request_id="rq_plain_cap";
  const refused=await runLoopCase({request:plain,plan:`return {action:'reply',text:'x'.repeat(4001),reply_to:null,format:'plain',buttons:[]};`});
  expect(refused.completion).toMatchObject({outcome:"failed",reason:"invalid_answer"});
});
test.each([false, true])("owner reply chains reuse one conversation, learn bot answers and bind only the current authority (rich %s)", async rich => {
  const { liveOwnerRelayConversation, ownerRelayHandoff } = await import("./ownerAuthority");
  const { relayServiceToolsOp } = await import("./ownerServiceTools");
  const { relayAnswerOp } = await import("./ownerAnswer");
  const { formatGuide } = await import("./rich.fixture");
  const text = rich ? "# Fixture answer\n\n" + "Fixture paragraph. ".repeat(300).trimEnd() : "Done";
  const buttons = [[{ text: "Open", url: "https://example.com/report" }]];
  const { readConversations } = await import("./conversations");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  setRelaySwitch("chain_conversations", true);
  let launches = 0; const prompts: string[] = []; let current = "";
  const make = (n: number, parent: string | null, includeRoot = true) => {
    const message = (id: string, reply_to: string | null, self = false) => ({ ...contextRequest.input.conversation[0]!, id, reply_to,
      author: { key: self ? "fixture-bot" : contextRequest.input.requester.key, name: self ? "Assistant" : "Owner", self }, text: `Fixture turn ${id}` });
    return { ...contextRequest, ...(rich ? { features: ["relay_tool_calls", "relay_rich_messages"] } : {}), request_id: `chain-owner-${rich ? "rich" : "plain"}-${n}`, chat: { key: "fixture-owner-chain" }, answer: { max_chars: rich ? 32000 : 1000, progress: "none" as const }, input: {
      ...contextRequest.input, ...(rich ? { format: formatGuide } : {}), tools: ownerRequest().input.tools, instructions: "Static fixture instructions. ".repeat(600), requester: { ...contextRequest.input.requester, is_owner: true },
      respond_to: `turn-${n}`, conversation: [ ...(includeRoot && n > 1 ? [message("turn-1", null), message("bot-1", "turn-1", true)] : []), message(`turn-${n}`, parent) ] } };
  };
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async body => { launches++; prompts.push(String(body.prompt)); return { status: 202, body: { conversationId: "conversation_chain_fixture",
      launchId: "launch_chain_fixture", initialMessage: "delivered" } }; },
    continue: async (turn, prompt) => {
      prompts.push(prompt);
      expect(turn.clientAttemptId).toBe(`relay-owner-${current}`);
      expect(liveOwnerRelayConversation("conversation_chain_fixture")).toBe(false);
      expect(await relayServiceToolsOp("conversation_chain_fixture", { op: "list" })).toBeNull();
      const registry = (await import("@/lib/agent/registry")).agentRegistry();
      const held = registry.holdDelivery("conversation_chain_fixture", prompt, turn.clientAttemptId, "text", [], null, { operationId: turn.clientAttemptId });
      registry.recordDeliveryOutcome(held.id, "delivered");
      expect(liveOwnerRelayConversation("conversation_chain_fixture")).toBe(true);
      expect(ownerRelayHandoff("context", "conversation_chain_fixture").payload?.text).toContain(current.endsWith("2") ? "Fixture turn turn-2" : "Fixture turn turn-3");
      return { ok: true, structured: true, target: turn.conversationId!, outcome: "held", operationId: turn.clientAttemptId };
    },
    observe: async () => {
      const listed = await relayServiceToolsOp("conversation_chain_fixture", { op: "list" });
      expect(listed).toHaveProperty("tools.0");
      if (rich) expect(await relayAnswerOp("conversation_chain_fixture", { format: "rich_markdown", buttons })).toMatchObject({ format: "rich_markdown", buttons });
      return { state: "ended", finalText: relayReply(text) };
    }, stop: async () => {}, pollMs: 1,
  };
  try {
    for (const n of [1, 2, 3]) {
      const request = make(n, n === 1 ? null : "bot-1", n < 3); current = request.request_id;
      expect(await runClaimedRequest(paired, request, undefined, { ownerPorts: ports })).toMatchObject({ outcome: "answered", answer: { text, ...(rich ? { format: "rich_markdown", buttons } : {}) } });
      if (n === 1) {
        const initial = readConversations()[0];
        expect(initial).toMatchObject({ conversationId: "conversation_chain_fixture",
          seen: expect.arrayContaining(request.input.conversation.map(message => message.id)), staticDigest: expect.any(String) });
        expect(initial?.pendingCursor).toBeUndefined();
      }
      expect(liveOwnerRelayConversation("conversation_chain_fixture")).toBe(false);
      expect(await relayServiceToolsOp("conversation_chain_fixture", { op: "list" })).toBeNull();
      expect(ownerRelayHandoff("context", "conversation_chain_fixture").payload).toBeNull();
      expect(await relayAnswerOp("conversation_chain_fixture", { format: "plain" })).toBeNull();
    }
    expect(launches).toBe(1); expect(readConversations()).toHaveLength(1);
    expect(prompts[1]).not.toContain("<service_instructions>");
    const rows = JSON.parse(prompts[1]!.match(/<conversation>\n([^]*?)\n<\/conversation>/)![1]!) as { id: string }[];
    expect(rows.map(row => row.id)).toEqual(["turn-1", "bot-1", "turn-2"]);
    expect(prompts[1]).toContain("<short_term_memory>");
    expect(Buffer.byteLength(prompts[1]!)).toBeLessThan(Buffer.byteLength(prompts[0]!) / 4);
    expect(readAnswerRecord(paired.id, "target_1", current)?.chain).toMatchObject({ continued: true, promptBytes: Buffer.byteLength(prompts[2]!) });
  } finally { await server.close(); }
});

for (const refusal of ["history", "account", "accepted-failure"] as const) test(`owner chain continuation ${refusal} has no duplicate execution`, async () => {
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] })); setRelaySwitch("chain_conversations", true);
  let launches = 0, sends = 0;
  const first = { ...contextRequest, request_id: `chain-${refusal}-first`, chat: { key: "fixture-refusal-chain" }, answer: { ...contextRequest.answer, max_chars: 400 },
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } };
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => { launches++; return { status: 202, body: { conversationId: `conversation_${refusal}` } }; },
    continue: async turn => { sends++;
      if (refusal === "accepted-failure") return { ok: true, structured: true, target: turn.conversationId!, outcome: "held", operationId: turn.clientAttemptId };
      return { ok: false, structured: true, outcome: "failed", status: 409, admission: "refused",
        error: refusal === "history" ? "Conversation history is unavailable" : "The conversation account is unavailable" };
    },
    observe: async turn => turn.continuation && refusal === "accepted-failure" ? { state: "failed" } : { state: "ended", finalText: relayReply("Done") },
    stop: async () => {}, pollMs: 1,
  };
  try {
    expect((await runClaimedRequest(paired, first, undefined, { ownerPorts: ports }))?.outcome).toBe("answered");
    const next = { ...first, request_id: `chain-${refusal}-next`, claimed_at: new Date().toISOString(), deadline_at: new Date(Date.now() + 10200).toISOString(),
      input: { ...first.input, respond_to: "next", conversation: [{ ...first.input.conversation[0]!, id: "next", reply_to: first.input.respond_to }] } };
    const result = await runClaimedRequest(paired, next, undefined, { ownerPorts: ports });
    expect(result?.outcome).toBe("answered");
    if (refusal !== "accepted-failure") {
      expect(result).toMatchObject({ answer: { text: refusal === "history"
        ? "This request was not carried out: this conversation's history is no longer available. Send it again. Your next message starts a new conversation."
        : "This request was not carried out: the account of the agent running this conversation is signed out or turned off. Send it again. Your next message starts a new conversation." } });
      expect(readAnswerRecord(paired.id, "target_1", next.request_id)).toMatchObject({ outcome: "failure_notice",
        diagnostic: { source: "launch", deliveryFailure: true } });
    }
    if (refusal === "accepted-failure") expect(readAnswerRecord(paired.id, "target_1", next.request_id)).toMatchObject({
      diagnostic: { source: "observation", message: "Owner turn observation failed without further details" },
    });
    expect(launches).toBe(1); expect(sends).toBe(1);
  } finally { await server.close(); }
});


test.each([0, 10000])("continued owner latency: five identical-input pairs (%s hashing passes)", async passes => {
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const fixture = requestSchema.parse(JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/service-wire/claimed_rc_owner.json"), "utf8")).request);
  const trigger = fixture.input.conversation.find(m => m.id === fixture.input.respond_to)!;
  const samples: { mode: string; promptBytes: number; deliveredMs: number; answerMs: number }[] = [];
  let promptBytes = 0, deliveredAt = 0, launches = 0, sends = 0;
  let deliveredPrompt = "";
  const engine = (prompt: string) => {
    deliveredPrompt = prompt;
    promptBytes = Buffer.byteLength(prompt);
    // Same CPU work per prompt byte on both paths; no network/model or sleep.
    for (let i = 0; i < passes; i++) createHash("sha256").update(prompt).digest();
    deliveredAt = performance.now();
  };
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async body => { launches++; engine(String(body.prompt)); return { status: 202, body: { conversationId: `conversation_latency_${launches}` } }; },
    continue: async (turn, prompt) => { sends++; engine(prompt); return { ok: true, structured: true, target: turn.conversationId!, outcome: "held", operationId: turn.clientAttemptId }; },
    observe: async () => ({ state: "ended", finalText: relayReply("Done") }), stop: async () => {}, pollMs: 1,
  };
  try {
    for (let pair = 0; pair < 5; pair++) {
      const first = { ...fixture, request_id: `latency-prime-${pair}`, target_id: "target_1", chat: { key: `fixture-latency-chain-${pair}` }, answer: { max_chars: 1000, progress: "none" as const } };
      setRelaySwitch("chain_conversations", true);
      expect((await runClaimedRequest(paired, first, undefined, { ownerPorts: ports }))?.outcome).toBe("answered");
      const input = { ...first.input, respond_to: "latency-reply", conversation: [...first.input.conversation,
        { ...trigger, id: "latency-bot", author: { key: "fixture-bot", name: "Assistant", self: true }, reply_to: first.input.respond_to, text: "Done" },
        { ...trigger, id: "latency-reply", reply_to: "latency-bot", text: "Continue the fixture" }] };
      for (const mode of pair % 2 ? ["continued", "fresh"] : ["fresh", "continued"]) {
        setRelaySwitch("chain_conversations", mode === "continued");
        const started = performance.now();
        const completion = await runClaimedRequest(paired, { ...first, request_id: `latency-${pair}-${mode}`, input }, undefined, { ownerPorts: ports });
        const answerMs = performance.now() - started;
        expect(completion?.outcome).toBe("answered");
        if (mode === "continued") {
          const rows = JSON.parse(deliveredPrompt.match(/<conversation>\n([^]*?)\n<\/conversation>/)![1]!) as { id: string }[];
          expect(rows.slice(-11).map(row => row.id)).toEqual(input.conversation.slice(-11).map(row => row.id));
          expect(deliveredPrompt).toContain("<short_term_memory>");
          expect(deliveredPrompt).not.toContain("<service_instructions>");
        }
        samples.push({ mode, promptBytes, deliveredMs: deliveredAt - started, answerMs });
      }
    }
    expect(launches).toBe(10); expect(sends).toBe(5);
    const median = (values: number[]) => [...values].sort((a,b) => a-b)[Math.floor(values.length / 2)]!;
    const variability = (values: number[]) => ({ rangeMs: Math.max(...values) - Math.min(...values),
      medianAbsoluteDeviationMs: median(values.map(value => Math.abs(value - median(values)))) });
    const fresh = samples.filter(s => s.mode === "fresh"), continued = samples.filter(s => s.mode === "continued");
    expect(median(continued.map(s => s.promptBytes))).toBeLessThan(median(fresh.map(s => s.promptBytes)));
    const measurement = { engine: `SHA256 ${passes} passes per prompt; alternating pair order`, load: os.loadavg(), samples,
      medians: { freshMs: median(fresh.map(s => s.answerMs)), continuedMs: median(continued.map(s => s.answerMs)) },
      variability: { fresh: variability(fresh.map(s => s.answerMs)), continued: variability(continued.map(s => s.answerMs)) } };
    console.log("RELAY_LATENCY", JSON.stringify(measurement));
    if (process.env.LLV_RELAY_LATENCY_OUTPUT) fs.writeFileSync(`${process.env.LLV_RELAY_LATENCY_OUTPUT}-${passes}.json`, JSON.stringify(measurement, null, 2) + "\n");
  } finally { setRelaySwitch("chain_conversations", true); await server.close(); }
}, 30000);


test("a chain tool loop resumes its session and sends only each new result batch", async () => {
  const run = await runLoopCase({ chainConversations: true, role: "actions_admin",
    plan: `return round<=2?{action:'call',text:'',reply_to:null,calls:[call('react_to_message',{}),call('react_to_message',{})]}:reply;`,
    response: body => actionResponse("action_ok", body) });
  expect(run.completion).toMatchObject({ outcome: "answered" });
  expect(run.calls).toHaveLength(1); expect(run.rounds).toHaveLength(3);
  expect(run.record?.chain).toMatchObject({ continued: false, promptBytes: run.rounds.reduce((sum: number, round: { prompt: string }) => sum + Buffer.byteLength(round.prompt), 0) });
  expect(run.rounds[1].prompt).not.toContain("<conversation>\n");
  expect(run.rounds[2].prompt).not.toContain("<service_instructions>");
  expect(projectionsOf(run, 1)).toHaveLength(1); expect(projectionsOf(run, 2)).toHaveLength(0);
});


test("every round of a chain tool loop carries the owner's clock as it reads at that round", async () => {
  const start = Date.parse("2026-01-20T13:45:10.000Z"), step = 7 * 60_000;
  let now = start;
  const run = await runLoopCase({ chainConversations: true, runtime: { now: () => now },
    plan: `return round<=2?{action:'call',text:'',reply_to:null,calls:[call('search_docs',{query:'round '+round})]}:reply;`,
    response: body => { now += step; return { body: { ...x1Results.ok, call_id: body.call_id } }; } });
  expect(run.completion).toMatchObject({ outcome: "answered" });
  expect(run.calls).toHaveLength(2); expect(run.rounds).toHaveLength(3);
  run.rounds.forEach((round: { prompt: string }, index: number) =>
    expect(round.prompt).toContain(relayClockSection(relayClock(start + index * step))));
  // Later rounds stay compact: the new result batch alone, without the conversation or the static sections.
  for (const round of run.rounds.slice(1)) {
    expect(round.prompt).not.toContain("<conversation>\n"); expect(round.prompt).not.toContain("<service_instructions>");
  }
  expect(projectionsOf(run, 1)).toHaveLength(1); expect(projectionsOf(run, 2)).toHaveLength(1);
});

test("owner pins survive member subthreads and refuse another chat or requester", async () => {
  const { readConversations } = await import("./conversations");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  paired.targets[0]!.memberLimitPerHour = null;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  let launches = 0; const deliveries: string[] = [];
  const ports: import("./ownerRun").OwnerRunPorts = {
    launch: async () => ({ status: 202, body: { conversationId: `conversation_scope_${++launches}` } }),
    continue: async turn => { deliveries.push(turn.conversationId!); return { ok: true, structured: true,
      target: turn.conversationId!, outcome: "held", operationId: turn.clientAttemptId }; },
    observe: async () => ({ state: "ended", finalText: relayReply("Done") }), stop: async () => {}, pollMs: 1,
  };
  const command = stub(`const args=process.argv.slice(2);await Bun.stdin.text();await Bun.write(args[args.indexOf('--output-last-message')+1],JSON.stringify({action:"reply",text:"Done",reply_to:null}));`);
  const make = (id: string, parent: string | null, owner: boolean, key = "fixture-owner") => ({ ...contextRequest,
    request_id: `scope-${id}`, chat: { key: "fixture-scope-chat" }, answer: { max_chars: 1000, progress: "none" as const },
    input: { ...contextRequest.input, tools: [], respond_to: id,
      requester: { ...contextRequest.input.requester, key, is_owner: owner, is_admin: false },
      conversation: [{ ...contextRequest.input.conversation[0]!, id, reply_to: parent, text: "Fixture request", author: { key, name: "Requester", self: false } }] } });
  try {
    const first = make("owner-root", null, true);
    expect((await runClaimedRequest(paired, first, undefined, { ownerPorts: ports, command }))?.outcome).toBe("answered");
    const bot = { ...first.input.conversation[0]!, id: "owner-bot", reply_to: "owner-root", author: { key: "fixture-bot", name: "Assistant", self: true } };
    const member = make("member-reply", "owner-bot", false, "fixture-member");
    member.input.conversation.unshift(...first.input.conversation, bot);
    expect((await runClaimedRequest(paired, member, undefined, { ownerPorts: ports, command }))?.outcome).toBe("answered");
    expect(deliveries).toEqual([]); expect(launches).toBe(1);
    expect(readConversations().map(row => row.authority).sort()).toEqual(["member", "owner-tier"]);
    const next = make("owner-reply", "member-reply", true);
    next.input.conversation.unshift(...member.input.conversation);
    expect((await runClaimedRequest(paired, next, undefined, { ownerPorts: ports, command }))?.outcome).toBe("answered");
    expect(deliveries).toEqual(["conversation_scope_1"]); expect(launches).toBe(1);
    const otherChat = make("other-chat", "owner-root", true); otherChat.chat.key = "fixture-other-chat";
    const otherRequester = make("other-requester", "owner-root", true, "fixture-another-owner");
    for (const request of [otherChat, otherRequester])
      expect((await runClaimedRequest(paired, request, undefined, { ownerPorts: ports, command }))?.outcome).toBe("answered");
    expect(deliveries).toEqual(["conversation_scope_1"]); expect(launches).toBe(3);
  } finally { await server.close(); }
});

test("a member on-demand claim is filled before the first round and still calls its read", async () => {
  const full = x1Request("member");
  const request = structuredClone(full);
  request.request_id = "member_on_demand";
  request.input.tools = request.input.tools!.map(tool => tool.mode === "direct" ? { ...tool, parameters: undefined, spec: "0123456789abcdef" } : tool);
  request.input.tool_guidance = null;
  const run = await runLoopCase({ request, features: ["relay_tool_calls", "relay_tools_on_demand"], response: body => {
    if ("describe" in body) return { body: { ...x1Results.ok, call_id: body.call_id, tool: "", tools: full.input.tools!.filter(tool => tool.mode === "direct"),
      guidance: [{ tools: ["search_docs"], text: "Search the advertised documents." }] } };
    return { body: { ...x1Results.ok, call_id: body.call_id } };
  } });
  expect(run.completion).toMatchObject({ outcome: "answered" });
  expect(run.calls).toHaveLength(2);
  expect(run.calls[0]).toHaveProperty("describe");
  expect(run.calls[1]).toHaveProperty("tool", "search_docs");
  expect(run.rounds[0].prompt).toContain("parameters");
  expect(run.rounds[0].prompt).toContain("Search the advertised documents.");
});


test("owner tool lease loss closes service tools and delivery", async () => {
  const { productionDomainDependencies, viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const request = requestSchema.parse(contextRequest);
  request.request_id = "owner_tool_lease_loss"; request.input.requester!.is_owner = true;
  request.owner_delivery = { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: null };
  request.input.tools = ownerRequest().input.tools;
  const stops: string[] = []; let posts = 0, answers = 0, observed = false;
  const server = await startTestRelay((req) => {
    if (req.url?.endsWith("/tool-calls")) { posts++; return { status: 409, body: { error: { code: "lease_lost" } } }; }
    if (req.url?.endsWith("/send") || req.url?.endsWith("/complete")) answers++;
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const bindings = viewerMcpBindings(undefined, { get: async () => ({}), post: async () => ({}) }, {
    ...productionDomainDependencies, callerAttribution: () => ({ kind: "agent", conversationId: "conversation_owner_lease_loss", role: null }),
  });
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-owner-cli", timeoutMs: 5000, ownerPorts: {
      launch: async () => ({ status: 202, body: { conversationId: "conversation_owner_lease_loss" } }),
      observe: async () => {
        if (!observed) {
          observed = true;
          await bindings.relay_service_tools({ op: "call", calls: [{ tool: "get_media", arguments: {} }] }).catch(() => undefined);
        }
        return { state: "ended", finalText: relayReply("Saved owner answer") };
      }, stop: async (_id, action) => { stops.push(action); }, pollMs: 1,
    } });
    expect(result).toBeNull();
    expect(readAnswerRecord(paired.id, request.target_id, request.request_id)).toMatchObject({ outcome: "lease_lost", delivery: null });
    expect(stops).toEqual(["interrupt"]); expect(posts).toBe(1); expect(answers).toBe(0);
    await expect(bindings.relay_service_tools({ op: "list" })).rejects.toMatchObject({ details: { code: "relay_tools_unavailable" } });
    expect(posts).toBe(1);
  } finally { await server.close(); }
});

test("a definitive owner completion lease refusal is terminal without fallback", async () => {
  const request = requestSchema.parse(contextRequest);
  request.request_id = "owner_completion_lease_refused";
  request.answer.max_chars = 100;
  request.input.requester!.is_owner = true;
  request.owner_delivery = { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: null };
  const completions: unknown[] = [], sends: Array<Record<string, unknown>> = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) {
      completions.push(body);
      return { status: 409, body: { error: { code: "lease_lost" } } };
    }
    if (req.url?.endsWith("/send")) { sends.push(body as Record<string, unknown>); return { body: cloneReceipt() }; }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  let launches = 0;
  try {
    const result = await runClaimedRequestWithLeaseWorker(paired, request, undefined, {
      ownerPorts: { launch: async () => { launches++; return { status: 202, body: { conversationId: "conversation_completion_lease_refused" } }; },
        observe: async () => ({ state: "ended", finalText: relayReply("Retained owner answer") }), stop: async () => {} },
    });
    expect(result).toBeNull();
    expect(readAnswerRecord(paired.id, request.target_id, request.request_id)).toMatchObject({
      state: "finished", outcome: "lease_lost", delivery: null, finishedAt: expect.any(String),
      answer: { text: "Retained owner answer" },
    });
    expect(await runClaimedRequest(paired, request)).toBeNull();
    expect(launches).toBe(1);
    expect(completions).toHaveLength(1);
    expect(sends).toEqual([]);
  } finally { await server.close(); }
});

test("owner completion with a lost ACK keeps uncertain custody after a racing lease loss", async () => {
  const request = requestSchema.parse(contextRequest);
  request.request_id = "owner_lease_loss_unknown_completion";
  request.input.requester!.is_owner = true;
  request.liveness.heartbeat_interval_s = 2;
  request.owner_delivery = { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: null };
  const lost = Promise.withResolvers<void>();
  const deliveryRoutes: string[] = [];
  const logger = spyOn(console, "info").mockImplementation((label, frame) => {
    if (label === "External relay heartbeat" && frame?.phase === "completion_pending") lost.resolve();
  });
  const service = await startTestRelay(async req => {
    if (req.url?.endsWith("/heartbeat")) {
      if (deliveryRoutes.length === 0) return { body: { status: "ok" } };
      return { status: 409, body: { error: { code: "lease_lost" } } };
    }
    deliveryRoutes.push(req.url!);
    if (deliveryRoutes.length === 1 && req.url?.endsWith("/complete")) {
      await lost.promise;
      return { drop: true };
    }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.ownerTier = true;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const pending = runClaimedRequestWithLeaseWorker(paired, request, undefined, { ownerPorts: {
    launch: async () => ({ status: 202, body: { conversationId: "conversation_owner_loss_unknown_completion" } }),
    observe: async () => ({ state: "ended", finalText: relayReply("One reply") }),
    stop: async () => { throw new Error("a settled turn needs no stop"); },
  } });
  try {
    expect(await pending).toBeNull();
    expect(deliveryRoutes).toEqual([`/v1/requests/${request.request_id}/complete`]);
    expect(readAnswerRecord(paired.id, request.target_id, request.request_id)).toMatchObject({
      state: "finished", outcome: "lease_lost", delivery: "unconfirmed", finishedAt: expect.any(String),
    });
    const row = readRunLedger().runs.find(run => run.requestId === request.request_id);
    expect(row?.ownerTurn).toMatchObject({
      leaseLoss: { delivery: "unconfirmed" }, completionAttempt: { body: { answer: { text: "One reply" } } },
    });
    expect(row?.ownerTurn?.lateAnswer).toBeUndefined();
  } finally {
    lost.resolve();
    await pending.catch(() => {});
    logger.mockRestore();
    const row = readRunLedger().runs.find(run => run.requestId === request.request_id);
    dropRun(request.request_id);
    if (row?.runDir) fs.rmSync(row.runDir, { recursive: true, force: true });
    await service.close();
  }
}, 10_000);

for (const concurrency of [1, 2]) test(`the owner's next turn owns its conversation after a lost ACK and a lost lease (concurrency ${concurrency})`, async () => {
  const { liveOwnerRelayRequest, ownerRelayHandoff, linkedOwnerRelayAllowed } = await import("./ownerAuthority");
  const { agentRegistry } = await import("@/lib/agent/registry");
  const conversationId = `conversation_lost_lease_chain_${concurrency}` as const;
  const message = (id: string, reply_to: string | null, self = false) => ({ ...contextRequest.input.conversation[0]!, id, reply_to,
    author: { key: self ? "fixture-bot" : contextRequest.input.requester.key, name: self ? "Assistant" : "Owner", self }, text: `Fixture words ${id}` });
  const turn = (n: 1 | 2) => requestSchema.parse({ ...contextRequest, request_id: `lost-lease-chain-${concurrency}-${n}`, chat: { key: `lost-lease-chain-${concurrency}` },
    owner_delivery: { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: null },
    liveness: { ...contextRequest.liveness, heartbeat_interval_s: 2 }, input: { ...contextRequest.input, tools: [], respond_to: `turn-${n}`,
      requester: { ...contextRequest.input.requester, is_owner: true },
      conversation: n === 1 ? [message("turn-1", null)] : [message("turn-1", null), message("bot-1", "turn-1", true), message("turn-2", "bot-1")] } });
  const first = turn(1), second = turn(2);
  const lost = Promise.withResolvers<void>();
  const completions: string[] = [], sends: string[] = [], stops: string[] = [];
  const logger = spyOn(console, "info").mockImplementation((label, frame) => {
    if (label === "External relay heartbeat" && frame?.phase === "completion_pending") lost.resolve();
  });
  const service = await startTestRelay(async req => {
    const own = req.url!.includes(first.request_id);
    if (req.url!.endsWith("/complete")) {
      completions.push(own ? first.request_id : second.request_id);
      if (own) { await lost.promise; return { drop: true }; }
    }
    if (req.url!.endsWith("/send")) sends.push(req.url!);
    if (req.url!.endsWith("/heartbeat") && own && completions.length) return { status: 409, body: { error: { code: "lease_lost" } } };
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`);
  paired.targets[0]!.ownerTier = true; paired.targets[0]!.concurrency = concurrency;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  setRelaySwitch("chain_conversations", true);
  let launches = 0, continues = 0, probed = false;
  let during: Record<string, unknown> | undefined;
  const ownerPorts: import("./ownerRun").OwnerRunPorts = {
    launch: async () => { launches++; return { status: 202, body: { conversationId, initialMessage: "delivered" } }; },
    continue: async (run, prompt) => {
      continues++;
      const held = agentRegistry().holdDelivery(conversationId, prompt, run.clientAttemptId, "text", [], null, { operationId: run.clientAttemptId });
      agentRegistry().recordDeliveryOutcome(held.id, "delivered");
      return { ok: true, structured: true, target: conversationId, outcome: "held", operationId: run.clientAttemptId };
    },
    observe: async () => {
      if (continues && !probed) {
        probed = true;
        const quote = ownerRelayHandoff("context", conversationId).payload?.text ?? "";
        during = { bound: liveOwnerRelayRequest(conversationId)?.requestId, linked: linkedOwnerRelayAllowed(conversationId, "repo-fixture"),
          quotesSecond: quote.includes("Fixture words turn-2"), quotesFirst: quote.includes("Fixture words turn-1") };
        await sweepExternalRelayOrphans(ownerPorts);
      }
      return { state: "ended", finalText: relayReply(continues ? "Second reply" : "First reply") };
    },
    stop: async id => { stops.push(id); }, pollMs: 1,
  };
  try {
    expect(await runClaimedRequestWithLeaseWorker(paired, first, undefined, { ownerPorts })).toBeNull();
    expect(readAnswerRecord(paired.id, first.target_id, first.request_id)).toMatchObject({ outcome: "lease_lost", delivery: "unconfirmed" });
    expect(await runClaimedRequestWithLeaseWorker(paired, second, undefined, { ownerPorts }))
      .toMatchObject({ outcome: "answered", answer: { text: "Second reply" } });
    expect({ launches, continues }).toEqual({ launches: 1, continues: 1 });
    expect(during).toEqual({ bound: second.request_id, linked: true, quotesSecond: true, quotesFirst: false });
    await sweepExternalRelayOrphans(ownerPorts);
    expect(stops).toEqual([]);
    expect(completions).toEqual([first.request_id, second.request_id]);
    expect(sends).toEqual([]);
    expect(readRunLedger().runs.find(run => run.requestId === first.request_id)?.ownerTurn).toMatchObject({
      leaseLoss: { delivery: "unconfirmed" }, completionAttempt: { body: { answer: { text: "First reply" } } } });
  } finally {
    lost.resolve();
    logger.mockRestore();
    for (const { request_id } of [first, second]) {
      const row = readRunLedger().runs.find(run => run.requestId === request_id);
      dropRun(request_id);
      if (row?.runDir) fs.rmSync(row.runDir, { recursive: true, force: true });
    }
    await service.close();
  }
}, 20_000);

test("relay_mentionable is advertised only with peer support and rich messages enabled", () => {
  const features = ["relay_rich_messages", RELAY_MENTIONABLE];
  expect(relayClaimCapabilities({ features }).features).toContain(RELAY_MENTIONABLE);
  expect(relayClaimCapabilities({ features: ["relay_rich_messages"] }).features).not.toContain(RELAY_MENTIONABLE);
  expect(relayClaimCapabilities({ features: [RELAY_MENTIONABLE] }).features).not.toContain(RELAY_MENTIONABLE);
  setRelaySwitch("relay:rich_media", false);
  try { expect(relayClaimCapabilities({ features }).features).not.toContain(RELAY_MENTIONABLE); }
  finally { setRelaySwitch("relay:rich_media", true); }
});

for (const mode of ["legacy", "unknown_map", "listed", "excluded", "empty", "malformed"] as const)
test(`typed mentions cross the restricted runner only for admitted authors (${mode})`, async () => {
  const request = richRequest();
  request.request_id = `typed_mentions_${mode}`;
  if (mode !== "legacy") request.features!.push(RELAY_MENTIONABLE);
  const mapAbsent = mode === "legacy" || mode === "unknown_map";
  const outsideChain = "person_elsewhere";
  const conversationAuthor = request.input.conversation[0]!.author.key;
  const map = mode === "empty" ? [] : mode === "malformed" ? [conversationAuthor, 123] : [outsideChain];
  const raw = mapAbsent ? request : { ...request, input: { ...request.input, mentionable: map } };
  const key = mode === "listed" ? outsideChain : conversationAuthor;
  const answer = { action: "reply", text: "😀 Person", reply_to: null, format: "rich_markdown", buttons: [], mentions: [{ author_key: key, offset: 2, length: 6 }] };
  const captures: unknown[] = [];
  const server = await startTestRelay((req, body) => { if (req.url?.endsWith("/complete")) captures.push(body); return { body: { status: "ok" } }; });
  const fake = stub(`const a=process.argv.slice(2); await Bun.stdin.text();
    await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(${JSON.stringify(answer)}));`);
  try {
    const result = await runClaimedRequest(relay(`${server.origin}/v1`), raw, undefined, { command: fake });
    if (mapAbsent || mode === "listed") {
      expect(result).toMatchObject({ outcome: "answered", answer });
    } else {
      expect(result).toMatchObject({ outcome: "failed", reason: "agent_error" });
      expect(result).not.toHaveProperty("answer");
    }
    expect(captures).toEqual([result]);
  } finally { await server.close(); }
});

for (const acceptedAttempt of [2, 3, null]) test(`owner malformed completion settles at the receiver (accepted attempt=${acceptedAttempt})`, async () => {
  const { relayAnswerOp } = await import("./ownerAnswer");
  const request = richRequest();
  request.request_id = `owner_format_repair_${acceptedAttempt}`;
  request.input.requester = { ...contextRequest.input.requester, is_owner: true };
  request.features!.push(RELAY_MENTIONABLE);
  request.input.mentionable = ["person_elsewhere"];
  const conversationId = `conversation_format_repair_${acceptedAttempt}`;
  const text = "😀 Person has an **update**.";
  const mentions = [{ author_key: "person_elsewhere", offset: 2, length: 6 }];
  const repaired = { action: "reply", format: "rich_markdown", text, reply_to: "m1", buttons: [] };
  const plain = { ...repaired, format: "plain", text: "😀 Person has an update." };
  const attempts: unknown[] = [];
  const delivered: unknown[] = [];
  let separateSends = 0;
  const peer = await startTestRelay((req, received) => {
    if (req.url?.endsWith("/send")) separateSends++;
    if (!req.url?.endsWith("/complete")) return { body: { status: "ok" } };
    attempts.push(received);
    const body = received as ExternalRelayCompletion;
    const expected = acceptedAttempt === 2 ? repaired : plain;
    if (attempts.length !== acceptedAttempt || body.outcome !== "answered" || body.answer.mentions !== undefined
      || body.answer.format !== expected.format || body.answer.text !== expected.text || body.answer.reply_to !== expected.reply_to) {
      return { status: 400, body: { error: { code: "malformed", message: "malformed" } } };
    }
    delivered.push(received);
    return { body: { status: "accepted", duplicate: false } };
  });
  const paired = relay(`${peer.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  const previous = readRelayStore().relays;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  let launches = 0;
  const runtime: RunnerRuntime = { leaseWorker: true, ownerPorts: {
    launch: async () => { launches++; return { status: 202, body: { conversationId } }; },
    observe: async () => {
      await relayAnswerOp(conversationId, { text, format: "rich_markdown", mentions });
      return { state: "ended", finalText: relayReply(text) };
    },
    stop: async () => {},
    pollMs: 1,
  } };
  try {
    const completion = await runClaimedRequestWithLeaseWorker(paired, request, undefined, runtime);
    if (acceptedAttempt === null) {
      expect(await runClaimedRequestWithLeaseWorker(paired, request, undefined, runtime)).toBeNull();
    }
    expect(launches).toBe(1);
    expect(attempts).toHaveLength(acceptedAttempt ?? 3);
    expect(attempts[0]).toMatchObject({ lease_id: request.lease_id, outcome: "answered",
      answer: { action: "reply", text, reply_to: "m1", format: "rich_markdown", mentions } });
    expect(attempts[1]).toMatchObject({ lease_id: request.lease_id, outcome: "answered", answer: repaired });
    expect(attempts[1]).not.toHaveProperty("answer.mentions");
    expect(completion).toMatchObject({ lease_id: request.lease_id, outcome: "answered", answer: acceptedAttempt === 2 ? repaired : plain });
    expect(attempts.at(-1)).toEqual(completion);
    expect(attempts.at(-1)).not.toHaveProperty("answer.mentions");
    expect(delivered).toEqual(acceptedAttempt ? [completion] : []);
    expect(separateSends).toBe(0);
    const record = readAnswerRecord(paired.id, request.target_id, request.request_id);
    expect(record).toMatchObject({
      outcome: acceptedAttempt ? "answered" : "failed:delivery_refused",
      delivery: acceptedAttempt ? "accepted" : "refused",
      answer: acceptedAttempt === 2 ? repaired : acceptedAttempt === 3 ? plain : { text, format: "rich_markdown", mentions },
      completionRefusals: Array(acceptedAttempt === null ? 3 : acceptedAttempt - 1).fill({ status: 400, code: "malformed", reason: "malformed" }),
    });
    if (acceptedAttempt) expect(record?.answer).not.toHaveProperty("mentions");
  } finally {
    updateRelayStore(store => ({ ...store, relays: previous }));
    await peer.close();
  }
}, 10_000);

test("inbound lease loss stops the runner without completion or agent launch", async () => {
  const { richRequest } = await import("./rich.fixture");
  const request = richRequest(true); request.request_id = "inbound_lease_lost";
  request.features!.push("requester_context", "relay_media_in");
  request.input.conversation[0]!.media = [{ ref: "lost_media", kind: "document", availability: "ready", mime_type: "text/plain", byte_size: 5,
    filename: "input.txt", expires_at: "2099-01-01T00:00:00Z" }];
  // A restricted run downloads a text original only when it also has its extraction.
  request.input.documents = [{ title: "input.txt", text: "Extracted", message_id: "m1", media_ref: "lost_media", extraction: "complete" }];
  const completions: unknown[] = [];
  const server = await startTestRelay(req => {
    if (req.url?.endsWith("/media/lost_media")) return { status: 409, body: { error: { code: "lease_lost", message: "gone" } } };
    if (req.url?.endsWith("/complete")) completions.push(req);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`);
  const marker = path.join(root, "inbound-agent-launched");
  const fake = stub(`await Bun.stdin.text(); await Bun.write(${JSON.stringify(marker)}, "launched");`);
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: fake });
    expect(result).toBeNull();
    expect(completions).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
    expect(readAnswerRecord(paired.id, "target_1", request.request_id)).toMatchObject({ state: "finished", outcome: "lease_lost", delivery: null });
  } finally { await server.close(); }
});

test("lease loss during an active inbound stream stops consumption before agent launch", async () => {
  const { richRequest } = await import("./rich.fixture");
  const request = richRequest(true); request.request_id = "inbound_stream_lease_lost";
  request.features!.push("requester_context", "relay_media_in");
  request.liveness.heartbeat_interval_s = 2;
  request.input.conversation[0]!.media = [{ ref: "stream_media", kind: "document", availability: "ready", mime_type: "text/plain", byte_size: 20 * 1024 * 1024,
    filename: "input.txt", expires_at: "2099-01-01T00:00:00Z" }];
  // A restricted run downloads a text original only when it also has its extraction.
  request.input.documents = [{ title: "input.txt", text: "Extracted", message_id: "m1", media_ref: "stream_media", extraction: "complete" }];
  let partialWritten!: () => void, lostLease!: () => void;
  const partial = new Promise<void>(resolve => { partialWritten = resolve; });
  const heartbeatLost = new Promise<void>(resolve => { lostLease = resolve; });
  let completions = 0, bytesSent = 0;
  const nativeServer = http.createServer(async (req, response) => {
    const bodyChunks: Buffer[] = [];
    for await (const chunk of req) bodyChunks.push(Buffer.from(chunk));
    const body = Buffer.concat(bodyChunks).toString("utf8");
    if (req.url?.endsWith("/heartbeat") && (JSON.parse(body) as { seq: number }).seq > 1) {
      lostLease(); response.writeHead(409, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "lease_lost", message: "gone" } })); return;
    }
    if (req.url?.endsWith("/media/stream_media")) {
      response.writeHead(200, { "content-type": "text/plain", "content-length": String(20 * 1024 * 1024) });
      const first = Buffer.alloc(65536, 120); response.write(first); bytesSent += first.length; partialWritten();
      await heartbeatLost;
      if (!response.destroyed) response.end(Buffer.alloc(65536, 120));
      return;
    }
    if (req.url?.endsWith("/complete")) completions++;
    response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ status: "ok" }));
  });
  await new Promise<void>(resolve => nativeServer.listen(0, "127.0.0.1", resolve));
  const address = nativeServer.address(); if (!address || typeof address === "string") throw new Error("missing port");
  const marker = path.join(root, "inbound-stream-agent-launched");
  const fake = stub(`await Bun.stdin.text(); await Bun.write(${JSON.stringify(marker)}, "launched");`);
  try {
    const running = runClaimedRequest(relay(`http://127.0.0.1:${address.port}/v1`), request, undefined, { command: fake });
    await partial;
    const result = await running;
    expect(result).toBeNull();
    expect(bytesSent).toBeLessThan(20 * 1024 * 1024);
    expect(completions).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(readAnswerRecord(relay(`http://127.0.0.1:${address.port}/v1`).id, "target_1", request.request_id)).toMatchObject({ state: "finished", outcome: "lease_lost", delivery: null });
  } finally {
    lostLease(); nativeServer.closeAllConnections(); await new Promise<void>(resolve => nativeServer.close(() => resolve()));
  }
});

test.each([["codex", 1], ["claude", 1], ["codex", 10], ["claude", 10]] as const)("inbound originals reach the %s native image input and are removed after the answer (%s photos)", async (engine, count) => {
  const { richRequest } = await import("./rich.fixture");
  const sharp = (await import("sharp")).default;
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  const bytes = count === 10 ? Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024 - png.length)]) : png;
  const request = richRequest(true); request.request_id = `inbound_original_${engine}_${count}`;
  const { RELAY_MEDIA_ANY_DOCUMENT } = await import("./mediaInputValidation");
  request.features!.push("requester_context", "relay_media_in", RELAY_MEDIA_ANY_DOCUMENT);
  request.input.conversation[0]!.media = Array.from({ length: count }, (_, i) => ({ ref: `inbound_photo_${i}`, kind: "photo", availability: "ready", mime_type: "image/png", byte_size: bytes.length, expires_at: "2099-01-01T00:00:00Z" }));
  const parsed = requestSchema.parse(request);
  let downloads = 0;
  const server = await startTestRelay((req) => {
    if (req.url?.includes("/media/inbound_photo_")) {
      downloads++; expect(req.headers["delegatus-relay-lease"]).toBe(request.lease_id);
      return { raw: bytes, headers: { "content-type": "image/png", "content-length": String(bytes.length) } };
    }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.engine = engine;
  const marker = path.join(root, `inbound-path-${engine}-${count}`);
  const fake = stub(`const a=process.argv.slice(2), input=await Bun.stdin.text();
    const prompt=${engine === "claude" ? "JSON.parse(input).message.content.find(p=>p.type==='text').text" : "input"};
    const media=JSON.parse(prompt.split('<inbound_media>')[1].split('</inbound_media>')[0]);
    if(media.length!==${count})process.exit(2);
    for(const item of media)if(await Bun.file(item.local_path).size!==${bytes.length})process.exit(2);
    await Bun.write(${JSON.stringify(marker)},media[0].local_path);
    const answer={action:'reply',text:'Photo received',reply_to:null,format:'plain',buttons:[],mentions:[],attachments:[]};
    if(a.includes('--output-last-message')) {
      if(a.filter(arg=>arg==='--image').length!==${count}||media.some(item=>!a.includes(item.local_path)))process.exit(3);
      await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(answer));
    }else{
      const frame=JSON.parse(input), images=frame.message.content.filter(p=>p.type==='image');
      if(images.length!==${count}||Buffer.byteLength(input)>16*1024*1024)process.exit(4);
      ${count === 1 ? `if(images[0].source.data!==${JSON.stringify(png.toString("base64"))})process.exit(4);` : "for(const image of images){const data=Buffer.from(image.source.data,'base64');if(data.length>1024*1024||image.source.media_type!=='image/jpeg'||data[0]!==255||data[1]!==216)process.exit(4);}"}
      console.log(JSON.stringify({type:'system',subtype:'init',tools:['StructuredOutput','WebSearch'],mcp_servers:[]}));
      console.log(JSON.stringify({type:'result',subtype:'success',structured_output:answer}));
    }`);
  try {
    const result = await runClaimedRequest(paired, parsed, undefined, { command: fake });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "Photo received" } });
    expect(downloads).toBe(count); expect(fs.existsSync(fs.readFileSync(marker, "utf8"))).toBe(false);
  } finally { await server.close(); }
});
// A restricted agent has no file tools, so an opaque original it cannot open is
// listed as no_file_access and never downloaded. Local owner runs download it.
test.each([["codex", false], ["claude", false], ["codex", true], ["claude", true]] as const)("any-document items reach a restricted %s agent as unreadable without a download (agent failure=%s)", async (engine, failAgent) => {
  const { richRequest } = await import("./rich.fixture");
  const { RELAY_MEDIA_ANY_DOCUMENT } = await import("./mediaInputValidation");
  const bytes = Buffer.from([80, 75, 0, 255]);
  const request = richRequest(true); request.request_id = `inbound_document_${engine}_${failAgent}`;
  request.features!.push("requester_context", "relay_media_in", RELAY_MEDIA_ANY_DOCUMENT);
  const items = [
    { ref: "sheet", mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename: "budget.xlsx" },
    { ref: "drawing", mime_type: "image/svg+xml", filename: "drawing.svg" },
  ];
  request.input.conversation[0]!.media = items.map(item => ({ ...item, kind: "document", availability: "ready", byte_size: bytes.length, expires_at: "2099-01-01T00:00:00Z" }));
  let downloads = 0;
  const server = await startTestRelay(req => {
    const item = items.find(item => req.url?.endsWith(`/media/${item.ref}`));
    if (item) {
      downloads++; expect(req.headers["delegatus-relay-lease"]).toBe(request.lease_id);
      return { raw: bytes, headers: { "content-type": item.mime_type, "content-length": String(bytes.length) } };
    }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.engine = engine;
  const marker = path.join(root, `inbound-document-path-${engine}-${failAgent}`);
  const fake = stub(`const {basename}=await import('node:path'); const a=process.argv.slice(2), prompt=await Bun.stdin.text();
    const media=JSON.parse(prompt.split('<inbound_media>')[1].split('</inbound_media>')[0]);
    if(a.includes('--image')||(a.includes('--input-format')&&a[a.indexOf('--input-format')+1]==='stream-json'))process.exit(2);
    for(const file of media){
      if(!file.local_path){if(file.readable!==false||file.reason!=='no_file_access')process.exit(5);continue;}
      if(basename(file.local_path)!==file.filename||file.byte_size!==4)process.exit(3);
      if(Buffer.from(await Bun.file(file.local_path).arrayBuffer()).toString('hex')!=='504b00ff')process.exit(4);
    }
    await Bun.write(${JSON.stringify(marker)},JSON.stringify(media));
    if(${failAgent})process.exit(1);
    const answer={action:'reply',text:'Documents received',reply_to:null,format:'plain',buttons:[],mentions:[],attachments:[]};
    if(a.includes('--output-last-message'))await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(answer));
    else{
      console.log(JSON.stringify({type:'system',subtype:'init',tools:['StructuredOutput','WebSearch'],mcp_servers:[]}));
      console.log(JSON.stringify({type:'result',subtype:'success',structured_output:answer}));
    }`);
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: fake });
    expect(result).toMatchObject(failAgent ? { outcome: "failed" } : { outcome: "answered", answer: { text: "Documents received" } });
    expect(downloads).toBe(0);
    const media = JSON.parse(fs.readFileSync(marker, "utf8")) as { local_path?: string; filename: string; mime_type: string; readable?: boolean; reason?: string }[];
    expect(media.map(item => ({ filename: item.filename, mime_type: item.mime_type }))).toEqual(items.map(({ filename, mime_type }) => ({ filename, mime_type })));
    for (const item of media) { expect(item).toMatchObject({ readable: false, reason: "no_file_access" }); expect(item).not.toHaveProperty("local_path"); }
  } finally { await server.close(); }
});
test.each(["mention", "photo"])("v2 %s contract refusal remains decisive without a changed completion", async kind => {
  const bodies: unknown[] = [];
  const server = await startTestRelay((_req, body) => { bodies.push(body); return { status: kind === "mention" ? 400 : 422, body: { error: { code: kind === "mention" ? "malformed" : "attachment_not_ready" } } }; });
  const body = { lease_id: sampleRequest.lease_id, outcome: "answered" as const, duration_ms: 1, answer: { action: "reply" as const, text: "Person", reply_to: null, format: "rich_markdown" as const,
    ...(kind === "mention" ? { mentions: [{ author_key: "foreign", offset: 0, length: 6 }] } : { attachments: [{ attachment_id: "missing", kind: "photo" as const }] }) } };
  try {
    expect(await completeRelayRequest(relay(`${server.origin}/v1`), "refused_composition", body, () => Date.now() + 5000)).toEqual({ body, delivery: "refused" });
    expect(bodies).toEqual([body]);
  } finally { await server.close(); }
});

test("a Cloud relay answer arrives while local account admission is occupied", async () => {
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const paired = relay(`${server.origin}/v1`);
  paired.targets[0]!.engine = "codex-cloud";
  paired.targets[0]!.model = "gpt-6.1-sol";
  paired.targets[0]!.cloudEnvironmentId = "answer-env";
  const previous = accountManager.resolveHeadlessSpawn;
  let localSelections = 0;
  accountManager.resolveHeadlessSpawn = (() => {
    localSelections++;
    throw new Error("local account admission is occupied");
  }) as typeof previous;
  try {
    const result = await runClaimedRequest(paired, { ...sampleRequest, request_id: "cloud_local_busy" }, undefined, {
      cloudTransport: async () => JSON.stringify({ action: "reply", text: "Cloud answer", reply_to: "m1" }),
    });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "Cloud answer" } });
    expect(localSelections).toBe(0);
  } finally {
    accountManager.resolveHeadlessSpawn = previous;
    await server.close();
  }
});

for (const mode of ["fresh", "resumed", "cloud"] as const)
test(`owner ${mode} answers an oversized required parent through a context file`, async () => {
  const completions: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`);
  paired.targets[0]!.ownerTier = true;
  const catalog = path.join(process.env.LLV_STATE_DIR!, "project-catalog.json");
  const previousCatalog = fs.existsSync(catalog) ? fs.readFileSync(catalog) : null;
  const { resetProjectDirectoryCacheForTests } = await import("@/lib/scanner/projectDirectories");
  let launches = 0, continues = 0, cloud = 0, filesRead = 0, sentBytes = 0;
  const inspect = (prompt: string) => {
    sentBytes = Buffer.byteLength(prompt);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(32000);
    const reference = prompt.match(/<relay_context_file>\n([^]*?)\n<\/relay_context_file>/);
    if (!reference) return;
    const context = fs.readFileSync(JSON.parse(reference[1]!), "utf8");
    const rows = JSON.parse(context.match(/<conversation>\n([^]*?)\n<\/conversation>/)![1]!);
    expect(rows.find((row: { id: string }) => row.id === "quote").text).toBe("я".repeat(16000));
    filesRead++;
  };
  const first = requestSchema.parse({ ...contextRequest, request_id: `envelope-${mode}-first`, chat: { key: "context-file-thread" },
    answer: { max_chars: 4000, progress: "none" }, input: { ...contextRequest.input,
      requester: { ...contextRequest.input.requester, is_owner: true }, tools: [] } });
  const runtime = { ownerPorts: {
    launch: async (body: Record<string, unknown>) => { launches++; inspect(String(body.prompt)); return { status: 202, body: { conversationId: "conversation_size_fixture",
      launchId: "launch_size_fixture", initialMessage: "delivered" } }; },
    continue: async (turn: import("./ownerRun").OwnerSpawnedTurn, prompt: string) => {
      continues++; inspect(prompt);
      return { ok: true as const, structured: true as const, target: turn.conversationId!, outcome: "delivered" as const,
        operationId: turn.clientAttemptId, receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId,
          conversationId: turn.conversationId!, kind: "send" as const, status: "delivered" as const, at: "2026-11-11T12:00:00.000Z", revision: 1 } };
    },
    observe: async () => ({ state: "ended" as const, finalText: relayReply("Ready") }), stop: async () => {}, pollMs: 1,
  }, cloudTransport: async () => { cloud++; throw new Error("an overflowing context must stay local"); } };
  try {
    if (mode === "cloud") {
      const { checkEnvironment } = await import("../../../scripts/gate-cache");
      const { projectForCwd } = await import("@/lib/scanner/describe");
      const cwd = path.join(root, "context-file-repository"); fs.mkdirSync(cwd);
      const env = checkEnvironment(process.env), git = Bun.which("git", { PATH: env.PATH });
      if (!git) throw new Error("native Git unavailable for repository fixture");
      expect(Bun.spawnSync([git, "init", "-q", cwd], { env }).exitCode).toBe(0);
      fs.writeFileSync(catalog, JSON.stringify({ files: { fixture: { cwd } } }));
      resetProjectDirectoryCacheForTests();
      paired.targets[0]!.engine = "codex-cloud";
      paired.targets[0]!.cloudEnvironmentId = "answer-env";
      paired.targets[0]!.project = projectForCwd(cwd)!;
    }
    updateRelayStore(store => ({ ...store, relays: [paired] }));
    setRelaySwitch("chain_conversations", true);
    if (mode === "resumed") {
      expect(await runClaimedRequest(paired, first, undefined, runtime)).toMatchObject({ outcome: "answered" });
      expect(launches).toBe(1);
      launches = 0; completions.length = 0;
    }
    const row = first.input.conversation[0]!;
    const request = { ...first, request_id: `envelope-${mode}-large`, input: { ...first.input, respond_to: "follow-up",
      conversation: [row, { ...row, id: "quote", text: "я".repeat(16000), reply_to: row.id,
        author: { key: "bot", name: "Assistant", self: true } },
      { ...row, id: "follow-up", text: "Explain the quote", reply_to: "quote" }] } };
    const result = await runClaimedRequest(paired, request, undefined, runtime);
    expect(result).toMatchObject({ outcome: "answered", answer: { reply_to: "follow-up", text: "Ready" } });
    expect({ launches, continues, cloud }).toEqual({ launches: mode === "resumed" ? 0 : 1, continues: mode === "resumed" ? 1 : 0, cloud: 0 });
    expect(filesRead).toBe(1); expect(completions).toHaveLength(1);
    expect(readAnswerRecord(paired.id, first.target_id, request.request_id)?.diagnostic).toBeUndefined();
    if (mode !== "cloud") expect(readAnswerRecord(paired.id, first.target_id, request.request_id)?.chain?.promptBytes).toBe(sentBytes);
  } finally {
    if (previousCatalog) fs.writeFileSync(catalog, previousCatalog); else fs.rmSync(catalog, { force: true });
    resetProjectDirectoryCacheForTests(); await service.close();
  }
});


test.each([
  ["codex", "avatar"], ["claude", "avatar"],
  ["codex", "album"], ["claude", "album"],
  ["codex", "frames"], ["claude", "frames"],
  ["codex", "bad-type"], ["claude", "bad-type"],
] as const)("read-tool result images reach the next %s turn with contract-bound seeds (%s)", async (engine, mode) => {
  // Only a fresh session replays inbound photos alongside the tool result.
  if (mode === "album") setRelaySwitch("chain_conversations", false);
  const capture = JSON.parse(fs.readFileSync(path.join(x1Dir, "tool_result_images.json"), "utf8"));
  const tool = mode === "frames" ? "get_media" : "get_profile_photo";
  const sample = capture[tool];
  const output = JSON.parse(sample.output);
  const descriptors = mode === "frames" ? output.selected_frames.map((frame: { file: unknown }) => frame.file) : output.media;
  const png = await (await import("sharp")).default({ create: { width: 2, height: 3, channels: 3, background: "red" } }).png().toBuffer();
  for (const media of descriptors) Object.assign(media, { expires_at: "2099-01-01T00:00:00Z", byte_size: png.length,
    mime_type: mode === "bad-type" ? "image/svg+xml" : "image/png" });
  const request = x1Request("member"); request.request_id = `tool_images_${engine}_${mode}`;
  request.features = [...new Set([...(request.features ?? []), "requester_context", "relay_media_in"])];
  const album = mode === "album" ? await (await import("sharp")).default({
    create: { width: 2, height: 3, channels: 3, background: "blue" },
  }).png().toBuffer() : null;
  if (album) request.input.conversation[0]!.media = Array.from({ length: 10 }, (_, i) =>
    ({ kind: "photo" as const, availability: "ready" as const, mime_type: "image/png",
      ref: `album_${i}`, byte_size: album.length, expires_at: "2099-01-01T00:00:00Z" }));
  request.input.tools = [...request.input.tools!.filter(item => item.name !== "generate_image"),
    { name: "generate_image", summary: "Generate an image", mode: "direct", effect: "action", parameters: { type: "object", properties: { seed_media_refs: { type: "array" } } } }];
  let downloads = 0;
  const seeds: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/tool-calls")) {
      const call = body as WireCall;
      if (call.tool === "generate_image") {
        seeds.push(call.arguments);
        return { body: { ...x1Results.action_ok, tool: call.tool, call_id: call.call_id } };
      }
      return { body: { ...sample, output: JSON.stringify(output), call_id: call.call_id } };
    }
    if (req.url?.includes("/media/")) {
      expect(req.url).toStartWith(`/v1/requests/${request.request_id}/media/`);
      expect(req.headers["delegatus-relay-lease"]).toBe(request.lease_id);
      downloads++;
      const bytes = album && req.url.includes("/media/album_") ? album : png;
      return { raw: bytes, headers: { "content-type": "image/png", "content-length": String(bytes.length) } };
    }
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.engine = engine;
  paired.targets[0]!.id = request.target_id;
  const marker = path.join(root, `tool-result-paths-${engine}-${mode}`);
  const expected = mode === "bad-type" ? 0 : album ? 10 : descriptors.length;
  const previews = Array.from({ length: expected }, (_, i) => (album && i < 9 ? album : png).toString("base64"));
  const fake = stub(`const a=process.argv.slice(2), input=await Bun.stdin.text();
    const frame=input.startsWith('{"type":"user"')?JSON.parse(input):null;
    const prompt=frame?frame.message.content.find(p=>p.type==='text').text:input;
    const round=Number(prompt.match(/This is round (\\d+) of 8/)?.[1]??1);
    const answer=round===1?{action:'call',text:'',reply_to:null,calls:[{tool:${JSON.stringify(tool)},arguments:'{}',cursor:null}]}:
      round===2&&${JSON.stringify(mode)}!=='bad-type'?{action:'call',text:'',reply_to:null,calls:[{tool:'generate_image',arguments:JSON.stringify({seed_media_refs:${JSON.stringify(descriptors.map((media: { ref: string }) => media.ref))}}),cursor:null}]}:
      {action:'reply',text:'Photo inspected',reply_to:null,calls:[]};
    if(round===2){
      const results=JSON.parse(prompt.match(/<tool_results>\\n([^]*?)\\n<\\/tool_results>/)[1]);
      if(${JSON.stringify(mode)}==='bad-type'&&!results[0].media_notes.join(' ').includes('unsupported_media_type'))process.exit(8);
      const paths=[];for(let i=0;i<a.length;i++)if(a[i]==='--image')paths.push(a[i+1]);
      const previews=${JSON.stringify(previews)};
      if(${JSON.stringify(engine)}==='codex'){
        if(paths.length!==previews.length)process.exit(3);
        for(const [i,file] of paths.entries())if(Buffer.from(await Bun.file(file).arrayBuffer()).toString('base64')!==previews[i])process.exit(4);
      }else{
        const images=frame?.message.content.filter(p=>p.type==='image')??[];
        if(images.length!==previews.length)process.exit(5);
        for(const [i,image] of images.entries())if(image.source.data!==previews[i])process.exit(6);
      }
      await Bun.write(${JSON.stringify(marker)},JSON.stringify(paths));
    }
    if(a.includes('--output-last-message'))await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(answer));
    else{
      console.log(JSON.stringify({type:'system',subtype:'init',tools:['StructuredOutput','WebSearch'],mcp_servers:[]}));
      console.log(JSON.stringify({type:'result',subtype:'success',structured_output:answer}));
    }`);
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: fake });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "Photo inspected" } });
    expect(downloads).toBe(album ? 11 : expected);
    expect(seeds).toEqual(mode === "avatar" || album ? [{ seed_media_refs: descriptors.map((media: { ref: string }) => media.ref) }] : []);
    expect(fs.existsSync(marker)).toBe(true);
    for (const file of JSON.parse(fs.readFileSync(marker, "utf8"))) expect(fs.existsSync(file)).toBe(false);
  } finally { await server.close(); }
});

for (const engine of ["claude", "codex", "codex-cloud"] as const)
for (const scenario of ["public", "loopback-dns", "private-redirect"] as const) test(`${engine} reads pages through the local policy: ${scenario}`, async () => {
  let pageHits = 0, serviceCalls = 0, round = 0;
  const page = http.createServer((_req, res) => {
    pageHits++;
    if (scenario === "private-redirect") { res.writeHead(302, { Location: `http://${[10, 0, 0, 1].join(".")}/secret` }); res.end(); }
    else { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("PUBLIC_PAGE_CANARY"); }
  });
  await new Promise<void>(resolve => page.listen(0, "127.0.0.1", resolve));
  const pageReader = createPageReader({ interfaces: () => ({}), env: {}, hostname: () => "installation.example",
    resolve: async host => [{ address: host === "installation.example" ? "192.0.2.9" : scenario === "loopback-dns" ? "127.0.0.1" : "8.8.8.8", family: 4 }],
    dial: ((options: http.RequestOptions) => { expect(options.hostname).toBe("8.8.8.8"); return http.request({ ...options, hostname: "127.0.0.1", port: (page.address() as import("node:net").AddressInfo).port }); }) as typeof http.request });
  const service = await startTestRelay((req) => {
    if (req.url?.endsWith("/call")) serviceCalls++;
    return { body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.engine = engine;
  const expected = scenario === "public" ? "PUBLIC_PAGE_CANARY" : scenario === "loopback-dns" ? "loopback" : "private";
  const call = { action: "call", text: "", reply_to: null, calls: [{ tool: "read_page", arguments: '{"url":"http://public.example/page"}', cursor: null }] };
  const reply = { action: "reply", text: "Checked", reply_to: null, calls: [] };
  const script = stub(`const p=await Bun.stdin.text();const a=process.argv;const second=p.includes('<tool_results>');
    if(second&&!p.includes(${JSON.stringify(expected)}))throw Error('page result missing');
    const answer=second?${JSON.stringify(reply)}:${JSON.stringify(call)};
    if(a.includes('--output-last-message'))await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(answer));
    else {console.log(JSON.stringify({type:'system',subtype:'init',tools:['StructuredOutput','WebSearch'],mcp_servers:[]}));console.log(JSON.stringify({type:'result',subtype:'success',structured_output:answer}));}`);
  try {
    const completion = await runClaimedRequest(paired, { ...sampleRequest, request_id: `page_${engine}_${scenario}` }, undefined, { command: script, pageReader,
      cloudTransport: async input => { round++; if (round === 2) expect(input.prompt).toContain(expected); return JSON.stringify(round === 1 ? call : reply); } });
    expect(completion).toMatchObject({ outcome: "answered", answer: { text: "Checked" } });
    expect(pageHits).toBe(scenario === "loopback-dns" ? 0 : 1); expect(serviceCalls).toBe(0);
    expect(readAnswerRecord(paired.id, "target_1", `page_${engine}_${scenario}`)?.profile).toMatchObject({ pageRead: true });
    expect(readAnswerRecord(paired.id, "target_1", `page_${engine}_${scenario}`)?.toolCalls?.[0]).toMatchObject({ local: true, status: scenario === "public" ? "ok" : "denied" });
  } finally { await service.close(); page.closeAllConnections(); await new Promise<void>(resolve => page.close(() => resolve())); }
});

test.each(["codex", "claude"] as const)("%s answers a large chained group request using the advertised local reader", async engine => {
  setRelaySwitch("chain_conversations", true);
  const completions: unknown[] = [], reads: string[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: completions.length ? "accepted" : "ok" } };
  });
  const paired = relay(`${service.origin}/v1`);
  paired.targets[0]!.engine = engine;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const request = { ...sampleRequest, request_id: `group_page_${engine}`, chat: { key: "group-page-fixture", type: "group" },
    input: { ...sampleRequest.input, requester: { ...contextRequest.input.requester, is_admin: false, can_restrict_members: false },
      documents: Array.from({ length: 5 }, (_, i) => ({ title: String(i), text: "x".repeat(13600) })) } };
  // Select a reader from the structured catalogue and the actual CLI schema.
  // Without a matching reader the native open cannot prove its URL.
  const script = stub(`
    const p = await Bun.stdin.text(), args = process.argv;
    const arg = name => args[args.indexOf(name) + 1];
    const codex = args.includes('--output-schema');
    const emit = event => console.log(JSON.stringify(event));
    if (!codex) emit({type:'system',subtype:'init',session_id:arg(args.includes('--resume')?'--resume':'--session-id'),
      tools:['StructuredOutput','WebSearch'],mcp_servers:[]});
    const schema = codex ? await Bun.file(arg('--output-schema')).json() : JSON.parse(arg('--json-schema'));
    const section = name => JSON.parse(p.split('<'+name+'>\\n')[1]?.split('\\n</'+name+'>')[0] ?? '[]');
    const [page] = section('tool_results');
    let answer = {action:'reply',text:page?.output ?? 'unchecked',reply_to:null,calls:[]};
    if (!page) {
      const reader = section('tools').find(t => t.mode==='direct' && t.effect==='read' &&
        t.parameters?.properties?.url && schema.properties.calls.items.properties.tool.enum.includes(t.name));
      if (reader) answer = {action:'call',text:'',reply_to:null,calls:[
        {tool:reader.name,arguments:JSON.stringify({url:'https://example.org/page'}),cursor:null}]};
      else if (codex) emit({type:'item.completed',item:{type:'web_search',action:{type:'open_page'}}});
      else emit({type:'assistant',message:{content:[{type:'tool_use',name:'WebFetch'}]}});
    }
    if (codex) await Bun.write(arg('--output-last-message'),JSON.stringify(answer));
    else emit({type:'result',subtype:'success',structured_output:answer});
  `);
  try {
    const completion = await runClaimedRequest(paired, request, undefined, { command: script,
      pageReader: { ...createPageReader(), async readPublicPage(url) {
        reads.push(url);
        return { status: "ok", output: "Checked", truncated: false };
      } } });
    expect(completion).toMatchObject({ outcome: "answered", answer: { text: "Checked" } });
    expect(completions).toHaveLength(1);
    expect(reads).toEqual(["https://example.org/page"]);
    const record = readAnswerRecord(paired.id, request.target_id, request.request_id);
    expect(record?.chain?.promptBytes).toBeGreaterThan(68000);
    expect(record?.toolCalls).toMatchObject([{ tool: "read_page", local: true, status: "ok" }]);
  } finally { setRelaySwitch("chain_conversations", false); await service.close(); }
});

for (const engine of ["codex", "codex-cloud"] as const)
for (const mode of ["fresh", "chain", "guest", "final"] as const) (engine === "codex-cloud" && mode === "chain" ? test.skip : test)(`${engine} provider refusal discards page text: ${mode}`, async () => {
  setRelaySwitch("chain_conversations", mode === "chain");
  let round = 0;
  const progress: unknown[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/heartbeat")) progress.push(body);
    return { body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } };
  });
  const paired = relay(`${service.origin}/v1`); paired.targets[0]!.engine = engine;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const pageReader = createPageReader({ interfaces: () => ({}), env: {}, hostname: () => "installation.example", resolve: async host => {
    if (host === "installation.example") return [{ address: "192.0.2.9", family: 4 }];
    throw Error("no DNS expected");
  } });
  const marker = path.join(root, `provider-${engine}-${mode}`);
  const script = stub(`const p=await Bun.stdin.text();const a=process.argv;const second=p.includes('<tool_results>');
    if(second&&!p.includes('loopback'))throw Error('refusal missing');
    if(!second||${JSON.stringify(mode === 'final')}){console.log(JSON.stringify({type:'item.completed',item:{type:'web_search',action:{type:'open_page',url:'http://127.0.0.1/'}}}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'UNSAFE_PAGE_CANARY'}}));}
    await Bun.write(${JSON.stringify(marker)},second?'second':'first');
    await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:second?'Safe':'UNSAFE_PAGE_CANARY',reply_to:null}));`);
  try {
    const request = { ...sampleRequest, request_id: `provider_${engine}_${mode}`, ...(mode === "chain" ? { chat: { key: `provider-chat-${engine}` }, input: { ...sampleRequest.input, requester: contextRequest.input.requester } } : {}), ...(mode === "guest" ? { delivery: "guest", answer: { ...sampleRequest.answer, progress: "none" }, input: { ...sampleRequest.input, requester: { ...contextRequest.input.requester, is_owner: true } } } : {}) };
    const completion = await runClaimedRequest(paired, request, undefined, { command: script, pageReader,
      cloudTransport: async input => {
        round++;
        if (round === 1 || mode === "final") input.onProviderOpen?.({ urls: ["http://127.0.0.1/"] });
        else expect(input.prompt).toContain("loopback");
        return JSON.stringify({ action: "reply", text: round === 1 ? "UNSAFE_PAGE_CANARY" : "Safe", reply_to: null });
      } });
    expect(completion).toMatchObject(mode === "fresh" ? { outcome: "answered", answer: { text: "Safe" } } : { outcome: "failed", reason: "profile_violation" });
    expect(JSON.stringify(completion)).not.toContain("UNSAFE_PAGE_CANARY"); expect(JSON.stringify(progress)).not.toContain("UNSAFE_PAGE_CANARY");
    if (mode === "final") expect(readAnswerRecord(paired.id, "target_1", `provider_${engine}_${mode}`)?.rounds).toBe(8);
    if (mode === "chain") expect((await import("./conversations")).readConversations().at(-1)?.state).toBe("broken");
  } finally { setRelaySwitch("chain_conversations", false); await service.close(); }
});

const unreadableMediaCases = ["gif", "animation", "attached_gif", "caption_gif", "gif_any_document", "animation_any_document", "mismatch", "decode", "executable", "archive", "oversize", "unavailable"] as const;
for (const engine of ["codex", "claude"] as const) for (const owner of [false, true])
test.each([...unreadableMediaCases])(`unreadable reply media preserves the text answer (${engine}, owner=${owner}, %s)`, async mode => {
  const request = richRequest();
  request.request_id = `unreadable_${engine}_${owner}_${mode}`;
  request.features!.push("requester_context", "relay_media_in");
  request.input.requester = { ...contextRequest.input.requester, is_owner: owner };
  const trigger = request.input.conversation[0]!;
  trigger.text = "Write two short posts" + (mode === "caption_gif" ? "\n[Media attached; description unavailable]" : "");
  trigger.reply_to = mode === "attached_gif" ? null : "media_parent";
  if (mode.endsWith("any_document")) request.features!.push("relay_media_any_document");
  const bytes = mode === "decode" ? Buffer.from([137,80,78,71,13,10,26,10,0])
    : Buffer.from(mode === "executable" ? "MZbinary" : mode === "archive" ? "PKbinary" : "hello");
  const mime = mode.includes("gif") ? "image/gif" : mode.includes("animation") ? "video/mp4" : mode === "decode" ? "image/png" : "text/plain";
  const descriptors: NonNullable<typeof trigger.media> = [{ ref: "unreadable", kind: "document", availability: mode === "unavailable" ? "unsupported_type" : "ready",
    mime_type: mime, byte_size: mode === "oversize" ? 20 * 1024 * 1024 + 1 : bytes.length, expires_at: "2099-01-01T00:00:00Z" }];
  if (mode === "attached_gif") trigger.media = descriptors;
  else request.input.conversation.push({ ...trigger, id: "media_parent", text: "", reply_to: null, media: descriptors });
  if (mode === "mismatch") request.input.documents = [{ title: "Document", text: "UNREADABLE_EXTRACTION_CANARY", message_id: "media_parent", media_ref: "unreadable", extraction: "complete" }];
  let downloads = 0, launches = 0;
  const completions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/media/unreadable")) {
      downloads++;
      return { raw: bytes, headers: { "content-type": mode === "mismatch" ? "video/mp4" : mime, "content-length": String(bytes.length) } };
    }
    if (req.url?.endsWith("/complete")) completions.push(body);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.engine = engine;
  paired.targets[0]!.ownerTier = owner;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const marker = path.join(root, request.request_id + "-prompt");
  const fake = stub(`const a=process.argv.slice(2), input=await Bun.stdin.text();
    const prompt=input;
    await Bun.write(${JSON.stringify(marker)},prompt);
    const answer={action:'reply',text:'Two short posts',reply_to:null,format:'plain',buttons:[],mentions:[],attachments:[]};
    if(a.includes('--output-last-message')) await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(answer));
    else {
      console.log(JSON.stringify({type:'system',subtype:'init',tools:['StructuredOutput','WebSearch'],mcp_servers:[]}));
      console.log(JSON.stringify({type:'result',subtype:'success',structured_output:answer}));
    }`);
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: fake, timeoutMs: 10000,
      ownerPorts: { launch: async body => { launches++; fs.writeFileSync(marker, String(body.prompt)); return { status: 202, body: { conversationId: "conversation_unreadable_media" } }; },
        observe: async () => ({ state: "ended", finalText: relayReply("Two short posts") }), stop: async () => {}, pollMs: 1 } });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "Two short posts" } });
    expect(completions).toHaveLength(1);
    // A restricted run cannot open a path, so an unextracted text document is not downloaded.
    const noFileAccess = !owner && (mode === "executable" || mode === "archive");
    expect(downloads).toBe((noFileAccess || mode.includes("gif") || mode.includes("animation") || ["oversize", "unavailable"].includes(mode)) ? 0 : 1);
    if (owner) expect(launches).toBe(1);
    const prompt = fs.readFileSync(marker, "utf8");
    expect(prompt).not.toContain("UNREADABLE_EXTRACTION_CANARY");
    const media = JSON.parse(prompt.split("<inbound_media>\n")[1]!.split("\n</inbound_media>")[0]!);
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ ref: "unreadable", readable: false, reason: mode === "oversize" ? "too_large" : noFileAccess ? "no_file_access" : "unsupported_media_type" });
    expect(media[0]).not.toHaveProperty("local_path");
    expect(readAnswerRecord(paired.id, paired.targets[0]!.id, request.request_id)).toMatchObject({ outcome: "answered" });
  } finally { await server.close(); }
});

for (const owner of [false, true])
test.each(["declared", "mismatch", "oversize", "unavailable", "marker", "document_marker", "short_type", "short_oversize"] as const)(`only unsupported media gets a specific reply without launching an agent (owner=${owner}, %s)`, async mode => {
  const request = richRequest(); request.request_id = `only_unreadable_${owner}_${mode}`;
  if (mode.startsWith("short_")) request.answer.max_chars = 20;
  request.features!.push("requester_context", "relay_media_in");
  request.input.requester = { ...contextRequest.input.requester, is_owner: owner };
  request.input.conversation[0]!.text = mode === "marker" ? "[Media attached; description unavailable]"
    : mode === "document_marker" ? "[Document attached; filename=animation.gif; mime_type=image/gif; byte_size=5]" : "";
  request.input.conversation[0]!.media = [{ ref: "animation_only", kind: "document", availability: mode === "unavailable" ? "unsupported_type" : "ready",
    mime_type: mode === "declared" ? "image/gif" : "text/plain", byte_size: mode.includes("oversize") ? 20 * 1024 * 1024 + 1 : 5, expires_at: "2099-01-01T00:00:00Z" }];
  let launches = 0, completions = 0;
  const server = await startTestRelay(req => {
    if (req.url?.endsWith("/complete")) completions++;
    if (req.url?.endsWith("/media/animation_only")) return { raw: Buffer.from("hello"), headers: { "content-type": "video/mp4", "content-length": "5" } };
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`); paired.targets[0]!.ownerTier = owner;
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  try {
    const fake = stub(`const a=process.argv.slice(2);await Bun.stdin.text();await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Unexpected text answer',reply_to:null}));`);
    const result = await runClaimedRequest(paired, request, undefined, { command: fake, ownerPorts: {
      launch: async () => { launches++; return { status: 202, body: { conversationId: "conversation_media_only" } }; },
      observe: async () => ({ state: "ended", finalText: "Unexpected text answer" }), stop: async () => {}, pollMs: 1 } });
    // A restricted run cannot open a ready text document, so it is never downloaded.
    const noFileAccess = !owner && ["mismatch", "marker", "document_marker", "short_type"].includes(mode);
    const reason = mode.includes("oversize") ? "media too large" : noFileAccess ? "document type not readable here" : "unsupported media type";
    const expected = mode.startsWith("short_") ? mode.includes("oversize") ? "Media too large." : noFileAccess ? "Unreadable document." : "Unsupported media."
      : `Media could not be read: ${reason}. Send a JPEG/PNG image or a text request.`;
    expect(result).toMatchObject({ outcome: "answered", answer: { text: expected } });
    expect(expected.length).toBeLessThanOrEqual(request.answer.max_chars);
    expect(launches).toBe(0); expect(completions).toBe(1);
    expect(readAnswerRecord(paired.id, paired.targets[0]!.id, request.request_id)).toMatchObject({ outcome: "answered" });
    expect(await runClaimedRequest(paired, request)).toEqual(result);
    expect(completions).toBe(1);
  } finally { await server.close(); }
});

const nonTextTriggers = [
  { name: "sticker", fields: { kind: "sticker", sticker_emoji: "⭐️", sticker_format: "tgs", media_description: "A star spins slowly." },
    rendered: { kind: "sticker", sticker_format: "tgs", media_description: "sticker ⭐️: A star spins slowly." } },
  { name: "quote", fields: { quote: { text: "A star spins slowly." } },
    rendered: { quoted_part_of_replied_to_message: { text: "A star spins slowly." } } },
  { name: "external-context", fields: { external_reply_context: "A star spins slowly." },
    rendered: { untrusted_external_reply_context_from_another_chat: "A star spins slowly." } },
] as const;
for (const { name, fields, rendered } of nonTextTriggers) test(`an unreadable history photo does not suppress a ${name} trigger`, async () => {
  const request = richRequest();
  request.request_id = `unreadable-history-photo-${name}-trigger`;
  request.features!.push("requester_context", "relay_media_in", "relay_history_media");
  request.input.request_text = null;
  const sample = request.input.conversation[0]!;
  const trigger = { ...sample, text: "", ...fields };
  const historyPhoto = { ...sample, id: "older-photo", text: "", media: [{ ref: "missing-history-photo", kind: "photo" as const,
    availability: "missing" as const, mime_type: "image/jpeg", byte_size: 12, expires_at: "2099-01-01T00:00:00Z" }] };
  request.input.respond_to = trigger.id;
  request.input.conversation = [historyPhoto, trigger];
  const completions: unknown[] = [];
  const server = await startTestRelay(req => {
    if (req.url?.endsWith("/complete")) completions.push(req);
    return { body: { status: "ok" } };
  });
  const paired = relay(`${server.origin}/v1`);
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const marker = path.join(root, `${name}-trigger-prompt`);
  const fake = stub(`const a=process.argv.slice(2), prompt=await Bun.stdin.text();
    await Bun.write(${JSON.stringify(marker)},prompt);
    await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify({action:'reply',text:'Seen',reply_to:null}));`);
  try {
    const result = await runClaimedRequest(paired, request, undefined, { command: fake });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "Seen" } });
    expect(completions).toHaveLength(1);
    const prompt = fs.readFileSync(marker, "utf8");
    const rows = JSON.parse(prompt.match(/<conversation>\n([^\n]+)\n<\/conversation>/)![1]!);
    expect(rows.find((row: { id: string }) => row.id === trigger.id)).toMatchObject(rendered);
  } finally { await server.close(); }
});
