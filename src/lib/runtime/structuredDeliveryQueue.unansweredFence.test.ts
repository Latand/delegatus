import { expect, test } from "bun:test";
import type { DeliveryReceipt, EngineHost, HostState, QueueEntry, RuntimeEvent } from "./engineHost";
import { RuntimeHostUnavailableError } from "./client";
import { StructuredDeliveryQueue, type StructuredDeliveryQueuePort } from "./structuredDeliveryQueue";

/*
 * Incident 2026-12-22: the journal committed a `delivering` fence, its answer
 * missed the request deadline, and the next pass of the same executor ended the
 * message uncertain. The engine had never been called.
 */

type Row = { status: string; revision: number; reason: string | null };
const TERMINAL = new Set(["delivered", "failed", "uncertain"]);
const OPERATION = "operation-one";
const CLAIM = "owner:1";
const TIMEOUT = "runtime host request timed out";

/** The fence write commits, or not, before its answer is lost. */
type Loss = "committed" | "never-arrived" | "none";

function fixture(losses: Loss[], options: { send?: () => Promise<DeliveryReceipt> } = {}) {
  const row: Row = { status: "queued", revision: 1, reason: null };
  const transitions: string[] = [];
  const inputs: string[] = [];
  const state: HostState = {
    status: "idle", sessionKey: "session-one", endpoint: "test:host", pid: 1, processStartIdentity: "1",
    eventCursor: 0, protocolVersion: "test", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null,
  };
  const host: EngineHost = {
    supportsSteer: true,
    attach: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {} }),
    send: async (entry: QueueEntry) => {
      inputs.push(entry.id);
      return options.send ? options.send() : { outcome: "turn-started", turnId: "turn-one" };
    },
    interrupt: async () => {}, answer: async () => {}, health: async () => state, release: async () => {},
  };
  const port: StructuredDeliveryQueuePort = {
    effects: async () => TERMINAL.has(row.status) ? [] : [{
      id: `effect:${OPERATION}`, kind: "runtime.send", eventSeq: 1,
      payload: { kind: "send", operationId: OPERATION, conversationId: "conversation-one", text: "hello", policy: "queue" },
    }],
    status: async () => ({ ...row }),
    settled: async () => false,
    hostClaim: async () => CLAIM,
    diagnosticError: () => {},
    transition: async (_operationId, status, details, transitionOptions) => {
      const loss = status === "delivering" ? losses.shift() ?? "none" : "none";
      if (loss === "never-arrived") throw new RuntimeHostUnavailableError(TIMEOUT);
      if (transitionOptions?.fromStatuses && !transitionOptions.fromStatuses.includes(row.status as never)) {
        throw new Error("runtime operation moved before its transition");
      }
      if (TERMINAL.has(row.status) && row.status !== status) throw new Error("runtime operation transition is invalid");
      row.status = status;
      row.revision += 1;
      row.reason = details?.reason ?? null;
      transitions.push(status);
      if (loss === "committed") throw new RuntimeHostUnavailableError(TIMEOUT);
    },
  };
  const queue = () => new StructuredDeliveryQueue(port, () => host, async () => false);
  return { row, transitions, inputs, state, host, queue };
}

const pass = (queue: StructuredDeliveryQueue) => queue.drainFreshAdmission("conversation-one").catch(() => undefined);

test("a committed fence whose answer timed out is continued by the executor that wrote it", async () => {
  const f = fixture(["committed"]);
  const queue = f.queue();
  await pass(queue);
  expect(f.row.status).toBe("delivering");
  expect(f.inputs).toEqual([]);
  await pass(queue);
  await pass(queue);
  expect(f.inputs).toEqual([OPERATION]);
  expect(f.row.status).toBe("delivered");
  expect(f.transitions).not.toContain("uncertain");
});

test("a fence write that never arrived is written again, and the message goes out once", async () => {
  const f = fixture(["never-arrived", "never-arrived", "committed"]);
  const queue = f.queue();
  for (let index = 0; index < 8; index += 1) await pass(queue);
  expect(f.inputs).toEqual([OPERATION]);
  expect(f.row.status).toBe("delivered");
  // The fence is never undone: a late write back could follow the hand-over.
  expect(f.transitions).toEqual(["delivering", "delivered"]);
});

test("a recipient that started a turn meanwhile gets the message once that turn ends", async () => {
  const f = fixture(["committed"]);
  const queue = f.queue();
  await pass(queue);
  Object.assign(f.state, { status: "active", activeTurnRef: "turn-other" });
  Object.assign(f.host, { sendWaitsForRunningTurn: true });
  await pass(queue);
  await pass(queue);
  expect(f.inputs).toEqual([]);
  expect(f.row.status).toBe("delivering");
  Object.assign(f.state, { status: "idle", activeTurnRef: null });
  await pass(queue);
  expect(f.inputs).toEqual([OPERATION]);
  expect(f.row.status).toBe("delivered");
});

test("a fence another executor wrote, or one from before a restart, still ends unverified", async () => {
  const f = fixture(["committed"]);
  await pass(f.queue());
  expect(f.row.status).toBe("delivering");
  // The successor holds no record of the write, and the claim has moved on.
  f.row.reason = f.row.reason!.replaceAll(CLAIM, "owner:0");
  await pass(f.queue());
  expect(f.inputs).toEqual([]);
  expect(f.row.status).toBe("uncertain");
});

test("a message whose fence was answered late and then reached the engine is never written again", async () => {
  const f = fixture(["committed", "none"], { send: async () => { throw new Error("engine connection closed"); } });
  const queue = f.queue();
  for (let index = 0; index < 5; index += 1) await pass(queue);
  expect(f.inputs).toEqual([OPERATION]);
  expect(f.row.status).not.toBe("queued");
});
