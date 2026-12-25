import { expect, test } from "bun:test";
import { StructuredInitialMessageTimeoutError, waitForStructuredInitialMessage } from "./structuredSpawn";
import { DELIVERY_UNVERIFIED_AFTER_ACTUATION } from "./unverifiedDeliveryReasons";

test.each(["failed", "uncertain", "rejected", "delivered"])("initial message disposition from the delivery journal (%s)", async status => {
  const ambiguous = status === "failed" || status === "uncertain";
  const reason = ambiguous ? DELIVERY_UNVERIFIED_AFTER_ACTUATION + ": no response" : "send refused";
  const result = await waitForStructuredInitialMessage({
    operationStatus: async () => ({ receipt: { status, reason } }),
  } as unknown as Parameters<typeof waitForStructuredInitialMessage>[0], "initial", { timeoutMs: 0 }).catch(error => error);
  if (status === "delivered") return expect(result).toBeUndefined();
  expect(result.message).toBe(reason);
  expect(result instanceof StructuredInitialMessageTimeoutError).toBe(ambiguous);
});
