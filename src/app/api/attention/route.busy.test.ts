import { expect, mock, test } from "bun:test";

import { NextRequest } from "next/server";

import { FileTransactionBusyError } from "@/lib/state/fileTransaction";

// A busy error that escapes the service remains retryable on every route.
// The real SQLite writer and the clock sweep are covered in route.storeBusy.test.ts.

const service = await import("@/lib/attention/service");
const busy = () => { throw new FileTransactionBusyError("attention state is busy"); };

mock.module("@/lib/attention/service", () => ({
  ...service,
  attentionForDevice: busy,
  raiseAttentionRequest: busy,
  answerAttentionRequest: busy,
}));

const { GET, POST } = await import("./route");
const { POST: ANSWER } = await import("./[id]/route");

const headers = { host: "127.0.0.1:8898", origin: "http://127.0.0.1:8898", "content-type": "application/json" };

async function expectBusy(response: Response): Promise<void> {
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "ATTENTION_STATE_BUSY", message: "attention state is busy" });
  /* Retryable, and said so: the caller should come back rather than give up. */
  expect(response.headers.get("Retry-After")).toBe("1");
}

test("a busy read outside the expiry sweep still reaches the route mapper", async () => {
  await expectBusy(await GET(new NextRequest("http://127.0.0.1:8898/api/attention?deviceId=device-a", { headers })));
});

test("raising a request while the record is locked is a retryable server condition", async () => {
  const response = await POST(new NextRequest("http://127.0.0.1:8898/api/attention", {
    method: "POST",
    headers,
    body: JSON.stringify({
      origin: "root-agent",
      intent: "show",
      target: { kind: "conversation", path: "/tmp/reviewer.jsonl" },
      frameAtCreation: { project: "demo", rect: { x: 0, y: 0, w: 600, h: 780 }, boardRevision: 4 },
      reason: "The reviewer finished with request-changes.",
    }),
  }));

  await expectBusy(response);
});

test("answering a request while the record is locked is a retryable server condition", async () => {
  const response = await ANSWER(
    new NextRequest("http://127.0.0.1:8898/api/attention/attention_1", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "decline", deviceId: "device-a" }),
    }),
    { params: Promise.resolve({ id: "attention_1" }) },
  );

  await expectBusy(response);
});
