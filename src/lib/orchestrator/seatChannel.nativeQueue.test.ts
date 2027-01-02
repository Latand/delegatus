import { teamStore, resetTeamStoreForTests } from "@/lib/team/store";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startComposerPayloadRuntime } from "@/lib/runtime/fixtures/composerPayloadRuntime";
import { UnixRuntimeHostClient } from "@/lib/runtime/client";
import { parseRuntimeCommand } from "@/lib/runtime/commands";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorRevocations } from "./seats";
import { reconcileSeatChannel, type SeatChannelPorts } from "./seatChannel";
import { enqueueStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";

const environment = { ...process.env };
afterEach(() => {
  setSystemTime();
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
  Object.assign(process.env, environment);
});

test.each(["queued", "legacy", "delivery-discarded", "message-author-access-lost"] as const)(
  "a seat rotation respects the winning Codex withdrawal: %s", async outcome => {
  setSystemTime(new Date("2026-10-16T12:06:32.000Z"));
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "seat-native-queue-"));
  const runtime = await startComposerPayloadRuntime(root, { secondConversation: true });
  const journalClient = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "rt.sock");
  const project = "seat-native-project";
  const seatKey = "native-first";
  beginOrchestratorSeatIntent({ project, mandate: "coordinate", mode: "existing", clientRequestId: seatKey, now: "2026-10-16T12:06:32.000Z" });
  completeOrchestratorSeatIntent({ project, clientRequestId: seatKey, conversationId: runtime.conversationId,
    path: runtime.artifactPath, now: "2026-10-16T12:06:32.000Z" });
  let nativeDeletionConfirmed = false;
  let nativeHeld = false;
  const redirects = outcome === "queued" || outcome === "legacy";
  let redirected = 0;
  const client = new Proxy(journalClient, {
    get(target, key) {
      if (key === "operationStatus") return async (operationId: string) => {
        const original = await target.operationStatus(operationId);
        if (operationId === "ordinary_queue_seat_send" && !nativeHeld && original) {
          return { ...original, receipt: { ...original.receipt, status: "failed", reason: "delivery-discarded" } };
        }
        return original;
      };
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const ports: SeatChannelPorts = {
    registry: runtime.registry,
    client,
    now: () => Date.parse("2026-10-16T12:06:32.000Z"),
    ownsTraffic: () => true,
    enqueue: async request => {
      if (outcome === "legacy") {
        expect(request.origin?.teammateId).toBe("m_author");
        expect(teamStore().latestConversationMember(request.conversationId!)).toBe("m_author");
      }
      redirected++;
      return enqueueStructuredMessage({ operationId: "seat_native_redirect", ...request }, {
        enabled: () => true, registry: () => runtime.registry, client: () => client,
      });
    },
    withdrawNative: async (conversationId, operationId) => {
      const entry = (await client.nativeQueueRead!(conversationId)).find(row => row.entryId === operationId);
      if (!entry) return false;
      if (!redirects) await client.nativeQueueTransition!(operationId, { phase: "seat-withdrawal", reason: outcome });
      nativeHeld = false;
      nativeDeletionConfirmed = true;
      return true;
    },
  };

  try {
    await runtime.hostUp();
    const operationId = "ordinary_queue_seat_send";
    const conversationId = runtime.conversationId as `conversation_${string}`;
    const source = runtime.registry.conversation(conversationId)!;
    const generation = source.generations.at(-1)!;
    runtime.journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: generation.id },
      hostKind: "codex-app-server", host: "hosted", turn: "running", activeTurnId: "held-turn", accountId: "fixture-account",
      capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
    } });
    const origin = outcome === "legacy" ? { kind: "operator" as const, teammate: true as const } : { kind: "operator" as const };
    if (outcome === "legacy") {
      const store = teamStore(), at = "2026-10-16T12:06:32.000Z";
      for (const id of ["m_author", "m_other"]) store.insertMember({ id, name: id, role: "member", status: "active",
        color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null });
      store.recordMessageAuthor({ clientMessageId: "ordinary-queue-seat-send", conversationId, memberId: "m_author", textDigest: null, at });
      store.admitConversationMember(conversationId, "m_other");
    }
    runtime.registry.holdDelivery(conversationId, "Deliver this once to the current seat", "ordinary-queue-seat-send", "text", [], null,
      { operationId, kind: "send", policy: "queue", origin });
    const command = parseRuntimeCommand("send", { conversationId, operationId,
      idempotencyKey: "ordinary-queue-seat-send", text: "Deliver this once to the current seat", policy: "queue" });
    // The authenticated route stamps the origin after parsing client input.
    if (command.kind !== "send") throw new Error("expected send");
    runtime.journal.executeOperation({ ...command, origin });
    expect(runtime.journal.effectBatch(100).some(row => row.kind === "runtime.native-queue")).toBe(true);
    const entry = (await client.nativeQueueRead!(conversationId)).find(row => row.entryId === operationId)!;
    const version = entry.versions.find(row => row.revision === entry.revision)!;
    expect(version.origin).toEqual(origin);
    if (outcome === "queued") {
      await client.nativeQueueTransition!(operationId, { phase: "prepared", input: [{ type: "text", text: version.text }], binding: entry.binding });
      await client.nativeQueueTransition!(operationId, { phase: "acknowledged", nativeSubmissionId: "native-held-send" });
    }
    nativeHeld = true;
    const owner = runtime.registry.readOnlySnapshot().deliveryOperationOwners[operationId]!;
    expect(owner).toMatchObject({ command: { kind: "send", policy: "queue" } });
    expect(owner.directAdmission).not.toBe("native-queue-add");

    const nextKey = "native-next";
    beginOrchestratorSeatIntent({ project, mandate: "coordinate", mode: "existing", clientRequestId: nextKey, now: "2026-10-16T12:06:33.000Z" });
    completeOrchestratorSeatIntent({ project, clientRequestId: nextKey, conversationId: runtime.successor!.conversationId,
      path: runtime.successor!.artifactPath, now: "2026-10-16T12:06:33.000Z" });
    const revocation = orchestratorRevocations().find(row => row.project === project)!;

    await reconcileSeatChannel(revocation, ports);

    expect(nativeDeletionConfirmed).toBe(true);
    expect(nativeHeld).toBe(false);
    if (redirects) expect(runtime.registry.readOnlySnapshot().heldDeliveries[owner.deliveryId]?.state).toBe("failed");
    else expect(runtime.journal.operationResult(operationId)?.receipt.reason).toBe(outcome);
    expect(redirected).toBe(redirects ? 1 : 0);
  } finally {
    await runtime.close();
    resetTeamStoreForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
