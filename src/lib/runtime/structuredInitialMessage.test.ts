import { expect, test } from "bun:test";
import { StructuredInitialMessageTimeoutError, waitForStructuredInitialMessage } from "./structuredSpawn";
import { DELIVERY_UNVERIFIED_AFTER_ACTUATION } from "./unverifiedDeliveryReasons";

test.each(["failed", "uncertain", "rejected", "delivered"])("initial message disposition from the delivery journal (%s)", async status => {
  const ambiguous = status === "failed" || status === "uncertain";
  const reason = status === "uncertain" ? "executor disappeared" : ambiguous ? DELIVERY_UNVERIFIED_AFTER_ACTUATION + ": no response" : "send refused";
  const result = await waitForStructuredInitialMessage({
    operationStatus: async () => ({ receipt: { status, reason } }),
  } as unknown as Parameters<typeof waitForStructuredInitialMessage>[0], "initial", { timeoutMs: 0 }).catch(error => error);
  if (status === "delivered") return expect(result).toBeUndefined();
  expect(result.message).toBe(reason);
  expect(result instanceof StructuredInitialMessageTimeoutError).toBe(ambiguous);
});

test.each(["uncertain", "failed"])("an earlier executor can confirm late (%s)", async status => {
  const { DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR } = await import("./unverifiedDeliveryReasons");
  const ids: string[] = [];
  let now = 0;
  await waitForStructuredInitialMessage({
    operationStatus: async (id: string) => {
      ids.push(id);
      return { receipt: ids.length === 1 ? { status, reason: DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR } : { status: "delivered" } };
    },
  } as unknown as Parameters<typeof waitForStructuredInitialMessage>[0], "initial", { now: () => now, sleep: async ms => { now += ms; } });
  expect(ids).toEqual(["initial", "initial"]);
});
