import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { OPERATOR_COOKIE, soloBrowserSession } from "@/lib/agent/operatorSession";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { peekSeatTickState, writeSeatTickState } from "@/lib/monitor/seatTickState";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } from "@/lib/orchestrator/seats";

import { GET, POST } from "./route";

test("the owner acknowledges the reviewed operation and a foreign or stale caller leaves the alarm intact", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seat-unconfirmed-route-"));
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = dir;
  const at = "2026-12-05T09:10:00.000Z";
  const registry = new AgentRegistry(path.join(dir, "registry.json"), () => false, undefined,
    { sqliteMode: "off", now: () => Date.parse(at) });
  setAgentRegistryForTests(registry);
  try {
    const project = "fixture";
    const seatPath = path.join(dir, "seat.jsonl");
    const { id: conversationId } = registry.ensureConversation("claude", seatPath, null);
    const requestId = "designate-fixture";
    beginOrchestratorSeatIntent({ project, clientRequestId: requestId, conversationId, mandate: "Run the fixture", mode: "existing", now: at });
    completeOrchestratorSeatIntent({ project, clientRequestId: requestId, conversationId, path: seatPath, now: at, preparedAuthCredentialBaseline: null });
    const seat = orchestratorSeatFor(project).active!;
    const delivery = registry.holdDelivery(conversationId, "Review this request", "review-request", "text", [], null, { operationId: "review-request", origin: { kind: "operator" } });
    registry.recordDeliveryOutcome(delivery.id, "failed", "confirmation timed out", "unverified");
    writeSeatTickState(project, { ...peekSeatTickState(project),
      hostRecoveryAlarm: { reason: "unverified-delivery", conversationId, seatEpoch: seat.seatEpoch, since: at } });
    const url = `http://localhost/api/orchestrator/seat/unconfirmed?project=${project}`;
    const owner = { host: "127.0.0.1", cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}` };
    const view = await GET(new NextRequest(url, { headers: owner }));
    expect(await view.json()).toMatchObject({ conversationId, seatEpoch: seat.seatEpoch, total: 1, rows: [{ operationId: "review-request" }] });
    const pending = registry.holdDelivery(conversationId, "Pending", "pending", "text", [], null,
      { operationId: "pending", origin: { kind: "operator" } });
    registry.beginDeliveryAttempt(pending.id, pending.generationId!);
    const relay = registry.holdDelivery(conversationId, "Relay", "relay", "text", [], null,
      { operationId: "relay", origin: { kind: "agent", role: "builder" } });
    registry.recordDeliveryOutcome(relay.id, "failed", "timeout", "unverified");
    const mixed = await (await GET(new NextRequest(url, { headers: owner }))).json();
    expect(mixed.unconfirmedListed).toBe(2);
    expect(mixed.rows).toContainEqual(expect.objectContaining({ operationId: "pending", delivery: { state: "accepted" } }));
    expect(mixed.rows).toContainEqual(expect.objectContaining({ operationId: "review-request", delivery: { state: "unknown" } }));
    expect(mixed.rows).toContainEqual(expect.objectContaining({ operationId: "relay", sender: expect.objectContaining({ kind: "agent" }) }));
    registry.recordDeliveryOutcome(pending.id, "delivered");
    registry.recordDeliveryOutcome(relay.id, "delivered", null, "delivered");
    const post = (seatEpoch: number, headers: Record<string, string>) => POST(new NextRequest(url, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ conversationId, seatEpoch, operationId: "review-request" }),
    }));
    const foreign = await post(seat.seatEpoch, { ...owner, [VIEWER_SPAWN_CAPABILITY_HEADER]: "foreign-caller" });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toMatchObject({ code: "DISMISS_NOT_PERMITTED" });
    expect((await post(seat.seatEpoch + 1, owner)).status).toBe(409);
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
    expect(registry.unconfirmedDeliveryOwners(conversationId)).toHaveLength(1);
    const result = await post(seat.seatEpoch, owner);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ changed: true, acknowledgement: { at, by: { kind: "operator", conversationId: null } } });
    expect((await GET(new NextRequest(url, { headers: owner }))).status).toBe(404);
    expect(registry.heldDeliveryById(delivery.id)?.state).toBe("failed");
  } finally {
    setAgentRegistryForTests(null);
    registry.close();
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
