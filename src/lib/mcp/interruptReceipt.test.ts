import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* Isolated state: no shared registry, delivery record or Viewer is reachable. */
const originalEnv = { ...process.env };
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-interrupt-receipt-"));
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR"]) {
  process.env[key] = path.join(sandbox, key);
  fs.mkdirSync(process.env[key]!, { recursive: true });
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:9";

const { viewerMcpBindings } = await import("./bindings");
const { McpToolRefusal } = await import("./server");

afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const CONVERSATION = "conversation_long_tool";

function interruptReceipt(operationId: string, status: string, extra: Record<string, unknown> = {}) {
  return { operationId, idempotencyKey: operationId, conversationId: CONVERSATION, kind: "interrupt", origin: "system",
    status, turnId: "turn-running", reason: null, admittedAt: "2026-12-17T13:31:22.587Z", at: "2026-12-17T13:31:23.466Z", ...extra };
}

/** A Viewer that admits the interrupt as `pending` and then answers the
    operation query with the statuses given, one per read. */
function viewer(statuses: string[], reason: string | null = null) {
  const reads: string[] = [];
  const posts: Array<Record<string, unknown>> = [];
  let operationId = "";
  return {
    reads, posts,
    control: {
      post: async (pathname: string, body: Record<string, unknown>) => {
        expect(pathname).toBe("/api/conversation-host");
        posts.push(body);
        operationId = String(body.operationId);
        return { ok: true, structured: true, target: CONVERSATION, operationId, receipt: interruptReceipt(operationId, "pending") };
      },
      get: async (pathname: string) => {
        reads.push(pathname);
        const status = statuses[Math.min(reads.length - 1, statuses.length - 1)]!;
        return { operationId, receipt: interruptReceipt(operationId, status, status === "failed" ? { reason } : {}) };
      },
    },
  };
}

test("conversation_action answers an interrupt with its settled receipt", async () => {
  const fixture = viewer(["delivering", "interrupted"]);
  const bindings = viewerMcpBindings(undefined, fixture.control);
  const result = await bindings.conversation_action({ clientRequestId: "interrupt-settles", action: "interrupt", conversationId: CONVERSATION });
  expect(result).toMatchObject({ settled: true, receipt: { status: "interrupted", turnId: "turn-running" } });
  expect(result).not.toHaveProperty("next");
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.reads).toHaveLength(2);
  expect(fixture.reads[0]).toBe(`/api/runtime/operations/${encodeURIComponent(String(fixture.posts[0]!.operationId))}`);
});

test("conversation_action carries the refusal reason of an interrupt that found no turn", async () => {
  const fixture = viewer(["failed"], "no-running-turn");
  const bindings = viewerMcpBindings(undefined, fixture.control);
  const result = await bindings.conversation_action({ clientRequestId: "interrupt-idle", action: "interrupt", conversationId: CONVERSATION });
  expect(result).toMatchObject({ settled: true, receipt: { status: "failed", reason: "no-running-turn" } });
});

test("an interrupt still unsettled at the call's deadline says where to read its outcome", async () => {
  const fixture = viewer(["pending"]);
  const bindings = viewerMcpBindings(undefined, fixture.control);
  const started = Date.now();
  const result = await bindings.conversation_action({ clientRequestId: "interrupt-open", action: "interrupt", conversationId: CONVERSATION },
    { deadlineAt: started + 1_500 });
  expect(Date.now() - started).toBeLessThan(1_500);
  expect(result).toMatchObject({ settled: false, receipt: { status: "pending" } });
  expect(typeof (result as { next?: unknown }).next).toBe("string");
});

test("a failing operation read keeps the admitted receipt and settles nothing", async () => {
  const fixture = viewer(["pending"]);
  fixture.control.get = async (pathname: string) => { fixture.reads.push(pathname); throw new Error("Viewer is restarting"); };
  const bindings = viewerMcpBindings(undefined, fixture.control);
  const result = await bindings.conversation_action({ clientRequestId: "interrupt-unread", action: "interrupt", conversationId: CONVERSATION },
    { deadlineAt: Date.now() + 1_200 });
  expect(result).toMatchObject({ settled: false, receipt: { status: "pending" } });
  expect(fixture.reads.length).toBeGreaterThan(0);
});

test("kill and other controls answer at admission as before", async () => {
  const fixture = viewer(["delivered"]);
  const bindings = viewerMcpBindings(undefined, fixture.control);
  const result = await bindings.conversation_action({ clientRequestId: "kill-admitted", action: "kill", conversationId: CONVERSATION });
  expect(result).not.toHaveProperty("settled");
  expect(fixture.reads).toHaveLength(0);
});

test("message_receipt answers a conversation_action operationId from the journal", async () => {
  const operationId = "mcp_conversation_action_9ab9312b8d688335dec47948";
  const reads: string[] = [];
  const bindings = viewerMcpBindings(undefined, {
    post: async () => { throw new Error("a receipt read posts nothing"); },
    get: async (pathname: string) => { reads.push(pathname); return { operationId, receipt: interruptReceipt(operationId, "interrupted") }; },
  });
  const answer = await bindings.message_receipt({ operationId });
  expect(answer).toEqual({
    operationId, conversationId: CONVERSATION, kind: "interrupt", control: true, state: "settled", status: "interrupted",
    reason: null, turnId: "turn-running", admittedAt: "2026-12-17T13:31:22.587Z", settledAt: "2026-12-17T13:31:23.466Z",
  });
  expect(reads).toEqual([`/api/runtime/operations/${operationId}`]);
});

test("message_receipt still refuses an id that names neither a send nor a control", async () => {
  const bindings = viewerMcpBindings(undefined, {
    post: async () => { throw new Error("a receipt read posts nothing"); },
    get: async () => { throw new Error("operation not found"); },
  });
  const refused = await bindings.message_receipt({ operationId: "unknown-operation" }).then(() => null, (error: unknown) => error);
  expect(refused).toBeInstanceOf(McpToolRefusal);
  expect((refused as InstanceType<typeof McpToolRefusal>).details).toMatchObject({ code: "OPERATION_UNKNOWN" });
});
