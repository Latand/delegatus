import { afterAll, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { projectForCwd } from "@/lib/scanner/describe";
import { projectSuccessionFor, recordProjectSuccessions } from "@/lib/projects/succession";
import { SPAWN_ADMISSION_MS, controlRequestId } from "./controlRequest";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, reconcileOrchestratorSeatSuccession } from "@/lib/orchestrator/seats";
import { Database } from "bun:sqlite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createFeedSession } from "@/components/feed/parse";
import { TimelineItem } from "@/components/feed/timeline/Timeline";
import { MessageProvenanceProvider, provenanceLookupFor } from "@/components/feed/messageProvenance";
import { heldDeliveryOccurrences } from "@/lib/runtime/deliveredMessageOccurrences";
import { call, causalFixture, cleanupStdioFixtures, downstream, fixtureState, removeDownstreamEvidence, sandboxDir, sendArguments, spawnArguments, type McpSession, type CausalFixture } from "./stdio.fixture";

afterEach(cleanupStdioFixtures);
afterAll(cleanupStdioFixtures);

test("send: acceptance, lost response, original-key recovery — one recipient delivery, across process restart", async () => {
  const fixture = await causalFixture("llv-1490-send-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    /* Lose the response AFTER the production handler accepted and the
       controlled recipient took the message. */
    fixture.control({ mode: "lose", sendEffect: "deliver" });
    const original = call(mcp, "send_message", sendArguments(fixture, "send-lost-1"));
    await fixture.marker("accepted");
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    const deliveredOrigin = fixture.effects().find((effect) => effect.kind === "recipient")?.origin as Record<string, unknown>;
    expect(deliveredOrigin).toMatchObject({ kind: "agent", role: "agent", conversationId: fixture.caller.conversationId });
    expect(typeof deliveredOrigin.project).toBe("string");
    await host.kill();
    const lost = await original;
    // The adapter cannot consult the stopped Viewer's receipt store. Recovery
    // below uses the same key after the service returns.
    expect(lost).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } });
    const operationId = String(fixture.effects().find(effect => effect.kind === "recipient")!.operationId);
    const settledSnapshot = fixture.registryFile();
    const occurrence = heldDeliveryOccurrences(fixture.recipient.transcriptPath, settledSnapshot);
    expect(occurrence).toMatchObject([{ origin: "agent", senderConversationId: fixture.caller.conversationId }]);
    const recipientEffect = fixture.effects().find((effect) => effect.kind === "recipient")!;
    expect(recipientEffect.text).toBe(sendArguments(fixture, "send-lost-1").text);
    const operatorLine = JSON.stringify({ type: "response_item", timestamp: new Date(Date.parse(occurrence[0]!.deliveredAt) - 30_000).toISOString(),
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Please check the last review result." }] } });
    const deliveredLine = JSON.stringify({ type: "response_item", timestamp: occurrence[0]!.deliveredAt,
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: recipientEffect.text }] } });
    fs.appendFileSync(fixture.recipient.transcriptPath, `${operatorLine}\n${deliveredLine}\n`);
    const feed = createFeedSession({ engine: "codex", fmt: "codex", showSvc: false, lineFilter: "" })
      .feed(fs.readFileSync(fixture.recipient.transcriptPath, "utf8").split("\n").filter(Boolean), 0).items;
    const lookup = provenanceLookupFor({ occurrences: occurrence }, feed.map((entry) => entry.item));
    const html = renderToStaticMarkup(React.createElement(MessageProvenanceProvider, { value: lookup },
      React.createElement(TimelineItem, { item: feed.at(-1)!.item })));
    expect(html).toContain("data-agent-author");
    expect(html).toContain(`#c=${fixture.caller.conversationId}`);
    expect(html).not.toContain("data-user-bubble");
    const operatorItem = feed.find((entry) => entry.item.kind === "user" && entry.item.text === "Please check the last review result.")?.item;
    expect(operatorItem).toBeDefined();
    const operatorHtml = renderToStaticMarkup(React.createElement(MessageProvenanceProvider, { value: lookup },
      React.createElement(TimelineItem, { item: operatorItem! })));
    expect(operatorHtml).toContain("data-user-bubble");
    expect(operatorHtml).not.toContain("data-agent-author");

    /* Recovery under the original key and unchanged payload, host restarted. */
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    const recovered = await call(mcp, "send_message", sendArguments(fixture, "send-lost-1", { recoveryOnly: true }));
    expect(recovered).toMatchObject({ ok: true, recovered: true, outcome: "settled", operationId, state: "delivered", replayed: true });
    const ordinary = await call(mcp, "send_message", sendArguments(fixture, "send-lost-1"));
    expect(ordinary).toMatchObject({ ok: true, recovered: true, outcome: "settled", operationId });

    /* The MCP process restarts against the same stores: same answer, no dispatch. */
    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    const afterRestart = await call(mcp, "send_message", sendArguments(fixture, "send-lost-1", { recoveryOnly: true }));
    expect(afterRestart).toMatchObject({ ok: true, outcome: "settled", operationId });
    const receipt = await mcp.client.callTool({ name: "message_receipt", arguments: { clientRequestId: "send-lost-1-receipt", operationId } });
    expect(receipt.structuredContent).toMatchObject({ ok: true, operationId, state: "delivered" });

    /* Exactly one recipient delivery and one reservation for the key. */
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    const reservations = Object.values(fixture.registryFile().heldDeliveries).filter((delivery) => delivery.clientMessageId === downstream("send_message", "send-lost-1"));
    expect(reservations).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("spawn: acceptance, lost response, original-key recovery — one launch, one conversation, one writer, across process restart", async () => {
  const fixture = await causalFixture("llv-1490-spawn-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    fixture.control({ mode: "lose" });
    const original = call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1"));
    await fixture.marker("accepted");
    const launched = fixture.effects().filter((effect) => effect.kind === "writer");
    if (launched.length !== 1) throw new Error(`writer effects: ${JSON.stringify(fixture.effects())}; responses: ${JSON.stringify(fixture.responses())}`);
    await host.kill();
    const lost = await original;
    expect(lost).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } });

    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    const recovered = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1", { recoveryOnly: true }));
    expect(recovered).toMatchObject({ ok: true, recovered: true, launchId: launched[0]!.launchId, conversationId: launched[0]!.conversationId, replayed: true });
    const ordinary = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1"));
    expect(ordinary).toMatchObject({ ok: true, recovered: true, launchId: launched[0]!.launchId });

    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    const afterRestart = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1", { recoveryOnly: true }));
    expect(afterRestart).toMatchObject({ ok: true, launchId: launched[0]!.launchId });

    expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
    const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-lost-1"));
    expect(receipts).toHaveLength(1);
    expect(new Set(receipts.map((receipt) => receipt.conversationId)).size).toBe(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("lookup before acceptance stays unknown, late acceptance is then found, and a late original response never regresses the terminal answer", async () => {
  const fixture = await causalFixture("llv-1490-late-");
  const host = await fixture.startHost();
  const original = await fixture.mcp({ name: "viewer-original" });
  const observer = await fixture.mcp({ name: "viewer-observer" });
  try {
    /* The host reaches the request and holds it BEFORE the handler runs. */
    fixture.control({ mode: "hold-before", sendEffect: "deliver" });
    const inFlight = call(original, "send_message", sendArguments(fixture, "send-late-1"));
    await fixture.marker("reached");
    const early = await call(observer, "send_message", sendArguments(fixture, "send-late-1", { recoveryOnly: true }));
    expect(early).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);

    /* Late acceptance: the handler runs, the recipient takes it, the original
       response is answered. Nothing was dispatched twice. */
    fixture.release();
    const settled = await inFlight;
    expect(settled).toMatchObject({ ok: true, replayed: false, outcome: "delivered", settled: true });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    const late = await call(observer, "send_message", sendArguments(fixture, "send-late-1", { recoveryOnly: true }));
    expect(late).toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId: settled.operationId });
    expect(late.original).toMatchObject({ ok: true, operationId: settled.operationId });

    /* A response that arrives AFTER a recovery already answered from
       terminal evidence: that answer was written when it was seen, so the
       original's own call receives it too, and nothing later replaces it. */
    fixture.resetMarkers();
    fixture.control({ mode: "hold", sendEffect: "deliver" });
    const held = call(original, "send_message", sendArguments(fixture, "send-late-2"));
    await fixture.marker("accepted");
    const during = await call(observer, "send_message", sendArguments(fixture, "send-late-2", { recoveryOnly: true }));
    expect(during).toMatchObject({ ok: true, outcome: "settled", state: "delivered" });
    fixture.release();
    const originalAnswer = await held;
    expect(originalAnswer).toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId: during.operationId, replayed: true });
    const after = await call(observer, "send_message", sendArguments(fixture, "send-late-2"));
    expect(after).toMatchObject({ ok: true, replayed: true, operationId: during.operationId });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(2);
  } finally {
    await original.close();
    await observer.close();
    await host.stop();
  }
}, 40_000);

test("network failure without dispatch proof stays unknown and never redelivers; proven pre-dispatch rejection has zero effects", async () => {
  const fixture = await causalFixture("llv-1490-negative-");
  let host = await fixture.startHost();
  const mcp = await fixture.mcp();
  try {
    /* The connection dies while the host holds the request BEFORE the
       handler runs: nothing executed, and nothing can prove it. */
    fixture.control({ mode: "hold-before" });
    const inFlight = call(mcp, "send_message", sendArguments(fixture, "send-cut-1"));
    await fixture.marker("reached");
    await host.kill();
    const cut = await inFlight;
    expect(cut).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false, details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);

    /* The host is back. The same key, ordinary or explicit, is a READ: the
       unknown stays unknown and the recipient still has nothing. */
    fixture.resetMarkers();
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-cut-1"))).toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-cut-1", { recoveryOnly: true }))).toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(fixture.effects()).toHaveLength(0);

    /* A route rejection without affirmative dispatch proof stays unknown. */
    const rejected = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-rejected-1", { cwd: path.join(fixture.sandbox, "missing") }));
    expect(rejected).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    /* The observed 4xx alone does not prove that no work was admitted. */
    expect(String(rejected.error)).not.toContain("connection was refused");
    const verdicts = fixture.responses().filter((response) => response.pathname === "/api/spawn" && response.body.includes("missing"));
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.status).toBeGreaterThanOrEqual(400);
    expect(verdicts[0]!.status).toBeLessThan(500);

    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-rejected-1", { cwd: path.join(fixture.sandbox, "missing") })))
      .toMatchObject({ ok: false, replayed: true, details: { outcome: "unknown" } });
    expect(fixture.effects()).toHaveLength(0);
    expect(Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-rejected-1"))).toHaveLength(0);

    await host.kill();
    const disconnected = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-unconnected"));
    expect(disconnected).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);
    host = await fixture.startHost();

    /* recoveryOnly under a key nothing ever claimed starts no work and writes
       nothing: unknown, because the original may still be on its way — and
       when it arrives it claims and dispatches exactly once. */
    const probe = await call(mcp, "send_message", sendArguments(fixture, "send-never-1", { recoveryOnly: true }));
    expect(probe).toMatchObject({ ok: false, code: "outcome_unknown", replayed: false, details: { outcome: "unknown", evidence: "none", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);
    const arrived = await call(mcp, "send_message", sendArguments(fixture, "send-never-1"));
    expect(arrived).toMatchObject({ ok: true, replayed: false, outcome: "delivered" });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", "send-never-1"))).toHaveLength(1);
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-never-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, outcome: "settled", operationId: arrived.operationId, state: "delivered" });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", "send-never-1"))).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("spoofing and concurrency: another caller, a changed payload, and two processes racing one key", async () => {
  const fixture = await causalFixture("llv-1490-spoof-");
  const host = await fixture.startHost();
  const owner = await fixture.mcp({ name: "viewer-owner" });
  const stranger = await fixture.mcp({ identified: false, name: "viewer-stranger" });
  const peer = await fixture.mcp({ name: "viewer-peer" });
  try {
    fixture.control({ mode: "respond", sendEffect: "queue" });
    const accepted = await call(owner, "send_message", sendArguments(fixture, "send-owned-1"));
    expect(accepted).toMatchObject({ ok: true, outcome: "queued", settled: false });

    /* An unidentified caller — the same key, the same payload, even forged
       caller fields — learns nothing, and cannot dispatch a fresh mutation
       either: the refusal is the same under an existing and an absent key. */
    const forged = await call(stranger, "send_message", sendArguments(fixture, "send-owned-1", {
      recoveryOnly: true,
      callerConversationId: fixture.caller.conversationId,
      callerProject: "spoofed",
    }));
    expect(forged).toMatchObject({ ok: false, code: "caller_unidentified", retryable: false });
    expect(forged.details).toBeUndefined();
    expect(JSON.stringify(forged)).not.toContain(String(accepted.operationId));
    for (const [name, args] of [
      ["send_message", sendArguments(fixture, "send-owned-1")],
      ["send_message", sendArguments(fixture, "send-anonymous-1")],
      ["spawn_agent", spawnArguments(fixture, "spawn-anonymous-1")],
    ] as const) {
      const refused = await call(stranger, name, args);
      expect(refused).toMatchObject({ ok: false, code: "caller_unidentified", replayed: false });
      expect(refused.details).toBeUndefined();
    }
    expect(fixture.effects().filter((effect) => [downstream("send_message", "send-anonymous-1"), downstream("spawn_agent", "spawn-anonymous-1")].includes(String(effect.clientMessageId ?? effect.clientAttemptId)))).toHaveLength(0);
    expect(fixture.responses().filter((response) => response.body.includes("anonymous"))).toHaveLength(0);
    expect(Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-anonymous-1"))).toHaveLength(0);

    /* The owner with a changed payload is a conflict, not a second send. */
    expect(await call(owner, "send_message", sendArguments(fixture, "send-owned-1", { text: "changed" })))
      .toMatchObject({ ok: false, code: "idempotency_conflict" });
    /* The owner's forged fields change the digest, never the authority. */
    expect(await call(owner, "send_message", sendArguments(fixture, "send-owned-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, outcome: "in-flight", operationId: accepted.operationId, state: "in-flight", nextAction: "original-key-lookup" });

    /* A peer can save terminal recovery before the original HTTP response
       reaches its MCP caller, so exercise both response orders deterministically. */
    for (const settlementOrder of ["original-first", "peer-first"] as const) {
      const requestId = `send-race-${settlementOrder}`;
      fixture.resetMarkers();
      fixture.control({ mode: settlementOrder === "peer-first" ? "hold" : "respond", sendEffect: "deliver" });

      const originalPending = call(owner, "send_message", sendArguments(fixture, requestId));
      let race: Record<string, unknown>[];
      if (settlementOrder === "peer-first") {
        /* Hold the original POST response after its single downstream request
           has completed. The peer reads and saves the terminal evidence first. */
        await fixture.marker("accepted");
        const recovered = await call(peer, "send_message", sendArguments(fixture, requestId));
        expect(recovered).toMatchObject({ ok: true, outcome: "settled", state: "delivered", replayed: true });
        fixture.release();
        race = [await originalPending, recovered];
      } else {
        const original = await originalPending;
        const recovered = await call(peer, "send_message", sendArguments(fixture, requestId));
        race = [original, recovered];
      }

      expect(race.every((answer) => answer.ok === true)).toBe(true);
      expect(typeof race[0]?.operationId).toBe("string");
      expect(new Set(race.map((answer) => answer.operationId)).size).toBe(1);
      expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", requestId))).toHaveLength(1);
      expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host" && response.body.includes(String(race[0]?.operationId)))).toHaveLength(1);
    }

    /* Keep the original same-key race: two MCP processes begin a fresh key
       together while the first downstream effect is still in flight. */
    fixture.resetMarkers();
    const concurrentKey = "send-race-simultaneous";
    fixture.control({ mode: "respond", sendEffect: "deliver", sendSettlementDelayMs: 500 });
    const concurrent = await Promise.all([
      call(owner, "send_message", sendArguments(fixture, concurrentKey)),
      call(peer, "send_message", sendArguments(fixture, concurrentKey)),
    ]);
    const ownerAnswer = concurrent.find((answer) => answer.replayed === false);
    const replayAnswer = concurrent.find((answer) => answer.replayed === true);
    expect(ownerAnswer).toMatchObject({ ok: true, outcome: "delivered", settled: true, operationId: expect.any(String) });
    expect(replayAnswer).toBeDefined();
    if (replayAnswer?.ok === false) {
      expect(replayAnswer).toMatchObject({ code: "outcome_unknown", retryable: false, details: { outcome: "unknown", nextAction: "original-key-lookup" } });
      expect(replayAnswer.operationId).toBeUndefined();
    } else {
      expect(replayAnswer).toMatchObject({ ok: true, operationId: ownerAnswer?.operationId });
    }
    expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", concurrentKey))).toHaveLength(1);
    expect(await call(peer, "send_message", sendArguments(fixture, concurrentKey)))
      .toMatchObject({ ok: true, operationId: ownerAnswer?.operationId, replayed: true });
  } finally {
    await owner.close();
    await stranger.close();
    await peer.close();
    await host.stop();
  }
}, 40_000);

test("send: admitted, response lost BEFORE the recipient acts, original-key recovery across MCP and host restart — one recipient delivery", async () => {
  const fixture = await causalFixture("llv-1490-send-barrier-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    /* The production handler admits the send (the reservation exists), the
       response is cut after its status line, and the recipient has NOT yet
       taken anything: two barriers, admission and execution, and the loss
       happens between them. */
    fixture.control({ mode: "cut", sendEffect: "deliver", admission: "hold-effect", sendSettlementDelayMs: 150 });
    const original = call(mcp, "send_message", sendArguments(fixture, "send-barrier-1"));
    await fixture.marker("admitted");
    await fixture.marker("accepted");
    expect(fixture.effects()).toHaveLength(0);
    const lost = await original;
    expect(lost).toMatchObject({ ok: true, recovered: true, outcome: "accepted", state: "in-flight", nextAction: "original-key-lookup" });
    expect(typeof lost.operationId).toBe("string");
    const operationId = lost.operationId as string;
    expect(fixture.effects()).toHaveLength(0);

    /* The MCP process that made the call is gone before anything executed.
       A fresh one, under the original key, reads the admission and starts
       nothing; the ordinary call under the key starts nothing either. */
    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, outcome: "accepted", operationId, replayed: true });
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1")))
      .toMatchObject({ ok: true, outcome: "accepted", operationId, replayed: true });
    expect(fixture.effects()).toHaveLength(0);

    /* Execution is released: the recipient takes the admitted send once. */
    fixture.execute();
    // The effect log precedes settlement. Wait for the committed outcome,
    // which the fixture deliberately delays to expose that ordering.
    await fixture.marker(`settled-${operationId}`);
    const recovered = await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1", { recoveryOnly: true }));
    expect(recovered).toMatchObject({ ok: true, outcome: "settled", operationId, state: "delivered", resend: "not-needed", nextAction: "follow-disposition" });

    /* The host restarts against the same stores: same answer, nothing new. */
    await host.kill();
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1")))
      .toMatchObject({ ok: true, outcome: "settled", operationId, state: "delivered" });
    const receipt = await mcp.client.callTool({ name: "message_receipt", arguments: { clientRequestId: "send-barrier-1-receipt", operationId } });
    expect(receipt.structuredContent).toMatchObject({ ok: true, operationId, state: "delivered" });

    const deliveries = fixture.effects().filter((effect) => effect.kind === "recipient");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ clientMessageId: downstream("send_message", "send-barrier-1"), operationId });
    expect(Object.values(fixture.registryFile().heldDeliveries).filter((delivery) => delivery.clientMessageId === downstream("send_message", "send-barrier-1"))).toHaveLength(1);
    expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host" && response.body.includes(operationId))).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("spawn: admitted, response lost BEFORE the writer acts, original-key recovery across MCP and host restart — one launch, one conversation, one writer", async () => {
  const fixture = await causalFixture("llv-1490-spawn-barrier-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    fixture.control({ mode: "cut", admission: "hold-effect" });
    const original = call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1"));
    await fixture.marker("admitted");
    await fixture.marker("accepted");
    expect(fixture.effects()).toHaveLength(0);
    const lost = await original;
    expect(lost).toMatchObject({ ok: true, recovered: true, nextAction: "original-key-lookup" });
    expect(["accepted", "in-flight"]).toContain(String(lost.outcome));
    const launchId = lost.launchId as string;
    const conversationId = lost.conversationId as string;
    expect(typeof launchId).toBe("string");
    expect(typeof conversationId).toBe("string");
    expect(fixture.effects()).toHaveLength(0);

    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, launchId, conversationId, replayed: true });
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1")))
      .toMatchObject({ ok: true, launchId, conversationId, replayed: true });
    expect(fixture.effects()).toHaveLength(0);

    fixture.execute();
    const deadline = Date.now() + 10_000;
    while (fixture.effects().length === 0) {
      if (Date.now() > deadline) throw new Error("the admitted launch never executed");
      await Bun.sleep(5);
    }
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, launchId, conversationId });

    await host.kill();
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1")))
      .toMatchObject({ ok: true, launchId, conversationId });

    const launches = fixture.effects().filter((effect) => effect.kind === "writer");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ launchId, conversationId, clientAttemptId: downstream("spawn_agent", "spawn-barrier-1") });
    const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-barrier-1"));
    expect(receipts).toHaveLength(1);
    expect(String(receipts[0]?.conversationId)).toBe(conversationId);
    expect(fixture.responses().filter((response) => response.pathname === "/api/spawn" && response.body.includes(launchId))).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

function designateFixtureSeat(fixture: CausalFixture, conversationId: string, key: string, now: string, cwd = fixture.sandbox) {
  const project = projectForCwd(cwd)!;
  return fixtureState(fixture, () => {
    beginOrchestratorSeatIntent({ project, mandate: "Inspect fixture launch recovery", clientRequestId: key, mode: "existing", conversationId, now });
    return completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId,
      path: fixture.registry.conversation(conversationId as `conversation_${string}`)!.generations.at(-1)!.path, now });
  });
}

function seedFixtureSuccessor(fixture: CausalFixture, number: number, cwd = fixture.sandbox) {
  const receipt = fixture.registry.beginSpawn("codex", cwd, { cwd, title: "Recovery successor" });
  const transcript = path.join(cwd, `successor-${number}.jsonl`);
  fs.writeFileSync(transcript, "{}\n");
  fixture.registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: `fixture-successor-${number}` },
    artifactPath: transcript, cwd, accountId: null, status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  return { conversationId: receipt.conversationId, capability: fixture.registry.rotateSpawnCapabilityForReceipt(receipt.launchId) };
}

function resumeFixtureClaim(fixture: CausalFixture) {
  fs.writeFileSync(path.join(fixture.sandbox, "markers", "dispatch"), "1");
}

function snapshotClaim(fixture: CausalFixture, key: string) {
  const filename = path.join(fixture.state, "mcp-receipts.sqlite");
  const db = new Database(filename);
  const receiptKey = `spawn_agent:${key}`;
  try {
    const row = db.query<{ binding_json: string }, [string]>(
      "SELECT binding_json FROM mcp_receipts WHERE receipt_key=? AND stage='claimed'").get(receiptKey)!;
    const binding = JSON.parse(row.binding_json);
    db.query("VACUUM INTO ?").run(path.join(fixture.sandbox, "claimed.sqlite"));
    return {
      binding,
      restore() {
        const current = new Database(filename);
        try {
          current.query("ATTACH DATABASE ? AS backup").run(path.join(fixture.sandbox, "claimed.sqlite"));
          expect(current.query("REPLACE INTO mcp_receipts SELECT * FROM backup.mcp_receipts WHERE receipt_key=?")
            .run(receiptKey).changes).toBe(1);
        } finally { current.close(); }
      },
    };
  } finally { db.close(); }
}

const closedLaunch = { code: "not_executed", details: { nextAction: "new-request-permitted" } };

for (const interrupt of ["crash", "rotation", "legacy"] as const) {
  test(`a persisted seat claim interrupted by ${interrupt} closes across MCP restart without dispatch`, async () => {
    const fixture = await causalFixture("claim-stop-", true);
    let host = await fixture.startHost();
    designateFixtureSeat(fixture, fixture.caller.conversationId, "initial-seat", "2024-01-01T00:00:00Z");
    let owner = await fixture.mcp();
    let successor: McpSession | undefined;
    const args = spawnArguments(fixture, "interrupted-launch");
    fixture.control({ holdClaim: true });
    const pending = call(owner, "spawn_agent", args);
    try {
      await fixture.marker("claimed");
      const current = seedFixtureSuccessor(fixture, 1);
      if (interrupt !== "rotation") await host.kill();
      designateFixtureSeat(fixture, current.conversationId, "replacement", "2099-01-01T00:00:00Z");
      if (interrupt === "rotation") {
        resumeFixtureClaim(fixture);
        expect(await pending).toMatchObject({ code: "caller_unidentified" });
        await host.kill();
      } else expect(await pending).toMatchObject({ code: "outcome_unknown" });
      await owner.close();
      if (interrupt === "legacy") {
        // Main persisted the same control identity without these two fields.
        const db = new Database(path.join(fixture.state, "mcp-receipts.sqlite"));
        try {
          db.exec(`UPDATE mcp_receipts SET binding_json=json_remove(binding_json,'$.caller.seatEpoch','$.spawnRegistry')
            WHERE receipt_key='spawn_agent:interrupted-launch';
            INSERT INTO mcp_receipts(receipt_key,digest,retention,storage_bytes,claimed_at,binding_json,stage)
            SELECT 'spawn_agent:outside-tenure',digest,retention,storage_bytes,claimed_at,
              json_set(binding_json,'$.claimedAt','2020-01-01T00:00:00Z','$.clientRequestId','outside-tenure'),stage
            FROM mcp_receipts WHERE receipt_key='spawn_agent:interrupted-launch'`);
        } finally { db.close(); }
      }
      fixture.control({ mode: "respond" });
      host = await fixture.startHost();
      successor = await fixture.mcp({ capability: current.capability });
      const read = { ...args, recoveryOnly: true };
      const page = await call(successor, "list_unknown_launch_claims", { limit: 1 });
      expect(page.items).toMatchObject(interrupt === "rotation" ? [] : [{ clientRequestId: args.clientRequestId }]);
      if (interrupt === "legacy") {
        expect(await call(successor, "list_unknown_launch_claims", { limit: 1, cursor: page.nextCursor })).toMatchObject({ items: [] });
        expect(await call(successor, "spawn_agent", { ...read, clientRequestId: "outside-tenure" })).toMatchObject({ code: "recovery_not_permitted" });
      }
      expect(await call(successor, "spawn_agent", read)).toMatchObject(closedLaunch);
      owner = await fixture.mcp();
      expect(await call(owner, "spawn_agent", args)).toMatchObject(closedLaunch);
      expect(fixture.responses()).toEqual([]);
      expect(fixture.effects()).toEqual([]);
    } finally {
      resumeFixtureClaim(fixture);
      await pending.catch(() => {});
      await owner.close();
      await successor?.close();
      await host.stop();
    }
  }, 50_000);
}

test("a restored claim follows project succession and rotation to the one reserved writer", async () => {
  const fixture = await causalFixture("claim-restore-", true);
  let host = await fixture.startHost();
  const project = projectForCwd(fixture.sandbox)!;
  designateFixtureSeat(fixture, fixture.caller.conversationId, "initial-seat", "2024-01-01T00:00:00Z");
  let owner = await fixture.mcp();
  let successor: McpSession | undefined;
  const args = spawnArguments(fixture, "restored-reservation");
  fixture.control({ holdClaim: true, settleWriter: true });
  const pending = call(owner, "spawn_agent", args);
  try {
    await fixture.marker("claimed");
    const saved = snapshotClaim(fixture, args.clientRequestId);
    resumeFixtureClaim(fixture);
    const launched = await pending;
    expect(launched.ok).toBe(true);
    const ids = { launchId: launched.launchId, conversationId: launched.conversationId };
    expect(fixture.registry.spawnReceiptForClientAttempt(saved.binding.downstreamKey)).toMatchObject({
      ...ids, mcpDispatchId: controlRequestId(saved.binding, "/api/spawn"),
    });
    await owner.close();
    await host.kill();
    saved.restore();
    expect(Bun.spawnSync(["git", "init", "--quiet", fixture.sandbox]).exitCode).toBe(0);
    fixtureState(fixture, () => {
      expect(recordProjectSuccessions([projectSuccessionFor(project, fixture.sandbox)], ({ source, target }) =>
        reconcileOrchestratorSeatSuccession(source, target, "2025-01-01T00:00:00Z"))).toHaveLength(1);
    });
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    owner = await fixture.mcp();
    expect(await call(owner, "list_unknown_launch_claims", {})).toMatchObject({ items: [{ clientRequestId: args.clientRequestId }] });
    const current = seedFixtureSuccessor(fixture, 1);
    designateFixtureSeat(fixture, current.conversationId, "successor-seat", "2099-01-01T00:00:00Z");
    successor = await fixture.mcp({ capability: current.capability });
    const otherCwd = sandboxDir("other-project-");
    const other = seedFixtureSuccessor(fixture, 2, otherCwd);
    designateFixtureSeat(fixture, other.conversationId, "other-seat", "2024-01-01T00:00:00Z", otherCwd);
    const foreign = await fixture.mcp({ capability: other.capability });
    try {
      expect(await call(foreign, "list_unknown_launch_claims", {})).toMatchObject({ ok: true, items: [] });
      for (const recoveryOnly of [false, true]) {
        const denied = await call(foreign, "spawn_agent", { ...args, recoveryOnly });
        expect(denied).toMatchObject({ code: "recovery_not_permitted" });
        expect(JSON.stringify(denied)).not.toContain(String(launched.launchId));
      }
    } finally { await foreign.close(); }
    expect(await call(successor, "list_unknown_launch_claims", {})).toMatchObject({ items: [{ clientRequestId: args.clientRequestId }] });
    expect(await call(successor, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, ...ids });
    expect(await call(owner, "spawn_agent", args)).toMatchObject({ ok: true, ...ids });
    expect(fixture.effects()).toMatchObject([{ kind: "writer", ...ids }]);
    expect(fixture.responses()).toHaveLength(1);
  } finally {
    resumeFixtureClaim(fixture);
    await pending.catch(() => {});
    await owner.close();
    await successor?.close();
    await host.stop();
  }
}, 60_000);

test("a starting launch keeps its positive admission through receipt removal and MCP restart", async () => {
  const fixture = await causalFixture("retained-spawn-");
  let host = await fixture.startHost();
  let owner = await fixture.mcp();
  const args = spawnArguments(fixture, "retained-reservation");
  try {
    const accepted = await call(owner, "spawn_agent", args);
    expect(accepted).toMatchObject({ ok: true, state: "starting" });
    const ids = { launchId: accepted.launchId, conversationId: accepted.conversationId };
    await owner.close();
    await host.kill();
    removeDownstreamEvidence(fixture, "spawn_agent", ids);
    host = await fixture.startHost();
    owner = await fixture.mcp();
    for (const recoveryOnly of [false, true]) {
      expect(await call(owner, "spawn_agent", { ...args, recoveryOnly })).toMatchObject({ ok: true, outcome: "accepted", ...ids });
    }
    expect(fixture.responses()).toHaveLength(1);
    expect(fixture.effects()).toMatchObject([{ kind: "writer", ...ids }]);
  } finally {
    await owner.close();
    await host.stop();
  }
}, 40_000);

test("only the current seat can page and fence its predecessor's lost dispatch before the late request arrives", async () => {
  const fixture = await causalFixture("late-spawn-", true);
  const host = await fixture.startHost();
  designateFixtureSeat(fixture, fixture.caller.conversationId, "initial-seat", "2024-01-01T00:00:00Z");
  const owner = await fixture.mcp();
  const stranger = await fixture.mcp({ caller: "other" });
  let successor: McpSession | undefined;
  let original: Promise<unknown> | undefined;
  try {
    fixture.control({ mode: "hold-before", holdClaim: true });
    const args = spawnArguments(fixture, "delayed-reservation");
    original = call(owner, "spawn_agent", args);
    await fixture.marker("claimed");
    const saved = snapshotClaim(fixture, args.clientRequestId);
    resumeFixtureClaim(fixture);
    await Promise.race([fixture.marker("reached"), original.then(() => { throw new Error("dispatch did not reach admission"); })]);
    saved.restore();
    fixture.control({ recoveryClockOffset: SPAWN_ADMISSION_MS });
    const current = seedFixtureSuccessor(fixture, 1);
    designateFixtureSeat(fixture, current.conversationId, "successor-seat", "2025-02-01T00:00:00Z");
    successor = await fixture.mcp({ capability: current.capability });
    const read = { ...args, recoveryOnly: true };
    expect(await call(stranger, "spawn_agent", read)).toMatchObject({ code: "recovery_not_permitted" });
    for (const session of [owner, stranger]) {
      expect(await call(session, "list_unknown_launch_claims", {})).toMatchObject({ code: "recovery_not_permitted" });
    }
    expect(await call(successor, "list_unknown_launch_claims", { project: "foreign" })).toMatchObject({ code: "recovery_not_permitted" });
    const page = await call(successor, "list_unknown_launch_claims", { limit: 1 });
    expect(page).toMatchObject({ ok: true, items: [{ clientRequestId: args.clientRequestId }] });
    expect(JSON.stringify(page)).not.toContain("Inspect the fixture checkout");
    expect(await call(successor, "list_unknown_launch_claims", { limit: 1, cursor: page.nextCursor })).toMatchObject({ items: [] });
    expect(await call(successor, "spawn_agent", { ...read, prompt: "changed" })).toMatchObject({ code: "recovery_not_permitted" });
    expect(await call(successor, "spawn_agent", read)).toMatchObject(closedLaunch);
    expect(fixture.registry.spawnAdmissionDecision(saved.binding.downstreamKey)).toEqual({
      dispatch: controlRequestId(saved.binding, "/api/spawn"), launch: null, conversation: null,
    });
    fixture.control({ mode: "respond" });
    fixture.release();
    await fixture.marker("answered");
    await original;
    expect(fixture.responses()).toMatchObject([{ pathname: "/api/spawn", status: 409 }]);
    expect(fixture.effects()).toEqual([]);
    expect(fixture.registry.spawnReceiptForClientAttempt(downstream("spawn_agent", args.clientRequestId))).toBeNull();
    expect(await call(successor, "list_unknown_launch_claims", {})).toMatchObject({ items: [] });
    expect(await call(successor, "spawn_agent", read)).toMatchObject({ code: "not_executed" });
  } finally {
    resumeFixtureClaim(fixture);
    fixture.release();
    await original?.catch(() => {});
    await owner.close();
    await stranger.close();
    await successor?.close();
    await host.stop();
  }
}, 60_000);

test("spawn_agent closes an expired dispatch after the receiver and MCP restart", async () => {
  const fixture = await causalFixture("lost-spawn-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  const args = spawnArguments(fixture, "lost-before-reservation");
  try {
    fixture.control({ mode: "hold-before" });
    const lost = call(mcp, "spawn_agent", args);
    await fixture.marker("reached");
    await host.kill();
    expect(await lost).toMatchObject({ code: "outcome_unknown" });
    await mcp.close();
    fixture.control({ mode: "respond", recoveryClockOffset: SPAWN_ADMISSION_MS });
    host = await fixture.startHost();
    mcp = await fixture.mcp();
    for (const recoveryOnly of [true, false]) {
      expect(await call(mcp, "spawn_agent", { ...args, recoveryOnly }))
        .toMatchObject({ code: "not_executed", details: { nextAction: "new-request-permitted" } });
    }
    expect(fixture.effects()).toHaveLength(0);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("a lookup from another process before the original ever claims stays unknown, writes nothing, and the original then dispatches once", async () => {
  const fixture = await causalFixture("llv-1490-before-claim-");
  const host = await fixture.startHost();
  const owner = await fixture.mcp({ name: "viewer-owner" });
  const observer = await fixture.mcp({ name: "viewer-observer" });
  try {
    fixture.control({ mode: "respond", sendEffect: "deliver" });
    for (const name of ["send_message", "spawn_agent"] as const) {
      const args = name === "send_message" ? sendArguments(fixture, "before-claim-1") : spawnArguments(fixture, "before-claim-1");
      const early = await call(observer, name, { ...args, recoveryOnly: true });
      expect(early).toMatchObject({ ok: false, code: "outcome_unknown", replayed: false, details: { outcome: "unknown", evidence: "none", nextAction: "original-key-lookup" } });
      /* The original, arriving after the lookup, is not suppressed: it
         claims, dispatches once, and the observer then reads its record. */
      const original = await call(owner, name, args);
      expect(original).toMatchObject({ ok: true, replayed: false });
      const late = await call(observer, name, { ...args, recoveryOnly: true });
      expect(late).toMatchObject({ ok: true, recovered: true, replayed: true });
      expect(late.operationId ?? late.launchId).toBe(original.operationId ?? original.launchId);
    }
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
  } finally {
    await owner.close();
    await observer.close();
    await host.stop();
  }
}, 40_000);

test("send: a delayed 409 after recovery already proved delivery never regresses the answer — across MCP restart, one recipient delivery", async () => {
  const fixture = await causalFixture("llv-1490-late-verdict-");
  const host = await fixture.startHost();
  let original = await fixture.mcp({ name: "viewer-original" });
  const observer = await fixture.mcp({ name: "viewer-observer" });
  try {
    /* The handler delivers, the response is held, and what the original
       finally receives is the server's ambiguity verdict naming the admitted
       operation — the answer that, taken alone, settles as verify-first. */
    fixture.control({ mode: "hold", sendEffect: "deliver", lateVerdict: { status: 409 } });
    const held = call(original, "send_message", sendArguments(fixture, "send-late-verdict-1"));
    await fixture.marker("accepted");
    const during = await call(observer, "send_message", sendArguments(fixture, "send-late-verdict-1", { recoveryOnly: true }));
    expect(during).toMatchObject({ ok: true, recovered: true, outcome: "settled", state: "delivered", resend: "not-needed", nextAction: "follow-disposition" });
    const operationId = during.operationId as string;
    expect(typeof operationId).toBe("string");

    fixture.release();
    const late = await held;
    expect(late).toMatchObject({ ok: true, outcome: "settled", state: "delivered", resend: "not-needed", operationId, replayed: true });
    expect(JSON.stringify(late)).not.toContain("verify-first");
    for (const session of [original, observer]) {
      expect(await call(session, "send_message", sendArguments(fixture, "send-late-verdict-1")))
        .toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId, replayed: true });
    }

    /* A fresh MCP process against the same store reads the same answer. */
    await original.close();
    original = await fixture.mcp({ name: "viewer-original-restarted" });
    expect(await call(original, "send_message", sendArguments(fixture, "send-late-verdict-1")))
      .toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId, replayed: true });
    const receipt = await original.client.callTool({ name: "message_receipt", arguments: { clientRequestId: "send-late-verdict-1-receipt", operationId } });
    expect(receipt.structuredContent).toMatchObject({ ok: true, operationId, state: "delivered" });

    const deliveries = fixture.effects().filter((effect) => effect.kind === "recipient");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ clientMessageId: downstream("send_message", "send-late-verdict-1"), operationId });
    expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host")).toHaveLength(1);
  } finally {
    await original.close();
    await observer.close();
    await host.stop();
  }
}, 40_000);

test("through the protocol: a lost claim discloses nothing to another caller, and an unreadable receipt row answers unknown without dispatching", async () => {
  const fixture = await causalFixture("llv-1490-store-damage-");
  const host = await fixture.startHost();
  const owner = await fixture.mcp({ name: "viewer-owner" });
  const other = await fixture.mcp({ caller: "other", name: "viewer-other" });
  try {
    fixture.control({ mode: "respond", sendEffect: "deliver" });
    const launched = await call(owner, "spawn_agent", spawnArguments(fixture, "spawn-lost-claim-1"));
    expect(launched).toMatchObject({ ok: true, replayed: false });
    const launchId = launched.launchId as string;
    const conversationId = launched.conversationId as string;
    const sent = await call(owner, "send_message", sendArguments(fixture, "send-corrupt-1"));
    expect(sent).toMatchObject({ ok: true, replayed: false });
    const operationId = sent.operationId as string;
    expect(fixture.effects()).toHaveLength(2);

    /* The receipt store is damaged underneath every process: the spawn's
       claim row is gone, and the send's row carries a binding that cannot be
       parsed. The downstream records — the launch receipt, the delivery —
       are intact. */
    const database = new Database(path.join(fixture.state, "mcp-receipts.sqlite"), { strict: true });
    database.query("DELETE FROM mcp_receipts WHERE receipt_key = ?").run("spawn_agent:spawn-lost-claim-1");
    database.query("UPDATE mcp_receipts SET binding_json = ? WHERE receipt_key = ?").run("{not json", "send_message:send-corrupt-1");
    database.close();

    for (const session of [other, owner]) {
      /* No claim: nothing establishes whose launch the intact receipt is, so
         nobody — another authenticated caller, or the owner — is handed it. */
      const absent = await call(session, "spawn_agent", spawnArguments(fixture, "spawn-lost-claim-1", { recoveryOnly: true }));
      expect(absent).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false, replayed: false, details: { outcome: "unknown", evidence: "none", nextAction: "original-key-lookup" } });
      expect(JSON.stringify(absent)).not.toContain(launchId);
      expect(JSON.stringify(absent)).not.toContain(conversationId);
      /* An unreadable row: unknown, with the guidance, and nothing read or
         dispatched on its behalf — explicit or ordinary. */
      for (const args of [sendArguments(fixture, "send-corrupt-1", { recoveryOnly: true }), sendArguments(fixture, "send-corrupt-1")]) {
        const unreadable = await call(session, "send_message", args);
        expect(unreadable).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false, details: { outcome: "unknown", evidence: "mcp-receipt-unreadable", nextAction: "original-key-lookup" } });
        expect(String(unreadable.error)).toContain("could not be read");
        expect(JSON.stringify(unreadable)).not.toContain(operationId);
      }
    }
    expect(fixture.effects()).toHaveLength(2);
    expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host")).toHaveLength(1);
    expect(fixture.responses().filter((response) => response.pathname === "/api/spawn")).toHaveLength(1);
  } finally {
    await owner.close();
    await other.close();
    await host.stop();
  }
}, 40_000);
