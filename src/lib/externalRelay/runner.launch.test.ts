import { sweepExternalRelayOrphans } from "./poller";
import { setRelaySwitch } from "./switches";
import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import { procBackend } from "@/lib/proc";
import { processMatches, terminateHeadlessReviewerGroup } from "@/lib/agent/headless";
import type { AccountContext } from "@/lib/accounts/contracts";
import { createManagedClaudeAccount } from "@/lib/accounts/claude";
import { advertisedSlots, HANDOFF_DETAIL, memberLimitDetail, runClaimedRequest as runClaimedRequestWithLeaseWorker, runningCount } from "./runner";
import { relayActivity } from "./activity";
import { dropRun, externalRelayFile, readRelayStore, readRunLedger, reserveRun, updateRelayStore, type PairedRelay } from "./store";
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
import { relay, runClaimedRequest, setupRunner } from "./runner.fixture";

const { root, account, stub } = setupRunner();

function askedBy<I extends { respond_to: string | null; conversation: readonly { id: string; author: { key: string } }[] }>(
  input: I, requester: Record<string, unknown> | null) {
  return { ...input, requester, conversation: !requester ? input.conversation : input.conversation.map(message =>
    message.id === input.respond_to ? { ...message, author: { ...message.author, key: String(requester.key) } } : message) };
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
  const requestId = "rq_ledger_failure";
  const relayStore = await import("./store");
  const write = relayStore.changeRunAsync;
  let injected = false;
  let writeError: unknown;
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
  // Keep the ledger unreadable through the launch write's async lock and read.
  const writer = spyOn(relayStore, "changeRunAsync").mockImplementation(async (...args) => {
    if (args[0] !== requestId || childPid === null || injected) return write(...args);
    injected = true;
    const file = externalRelayFile("runs");
    const original = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "{broken");
    try {
      await write(...args);
    } catch (error) {
      writeError = error;
      throw error;
    } finally {
      fs.writeFileSync(file, original);
    }
  });
  try {
    const outcome = await runClaimedRequest(paired, {
      ...sampleRequest, request_id: requestId,
    }, undefined, {
      command: script,
      processIdentity: (pid) => {
        const identity = procBackend.processIdentity(pid);
        if (childPid === null) {
          childPid = pid;
          childIdentity = identity;
        }
        return identity;
      },
    });
    expect(injected).toBe(true);
    expect(writeError).toBeInstanceOf(SyntaxError);
    expect(outcome).toMatchObject({ outcome: "failed", reason: "agent_error" });
    expect(aliveAtCompletion).toBe(false);
    expect(groupAliveAtCompletion).toBe(false);
    expect(slotsAtCompletion).toBe(0);
    expect(readRunLedger().runs).toEqual([]);
    expect(runningCount(paired.id, "target_1")).toBe(0);
  } finally {
    writer.mockRestore();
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
  })) as typeof accountManager.resolveHeadlessSpawn;
  try {
    const outcome = await runClaimedRequest(relay(`${server.origin}/v1`), {
      ...sampleRequest, request_id: "rq_exhausted",
    });
    expect(outcome).toMatchObject({ outcome: "declined", reason: "no_capacity" });
    expect(outcome?.outcome === "declined" && outcome.retry_after_s).toBeGreaterThanOrEqual(3598);
    expect(outcome?.outcome === "declined" && outcome.retry_after_s).toBeLessThanOrEqual(3600);
    expect(completions).toHaveLength(1);
  } finally {
    accountManager.resolveHeadlessSpawn = (() => ({ kind: "available", account })) as typeof accountManager.resolveHeadlessSpawn;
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
