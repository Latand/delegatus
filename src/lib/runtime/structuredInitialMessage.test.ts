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

test.each(["uncertain", "failed", "settlement"])("an earlier executor can confirm late (%s)", async variant => {
  const { SEND_UNVERIFIED_REASON } = await import("./sendSettlement");
  const status = variant === "settlement" ? "failed" : variant;
  const { DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR } = await import("./unverifiedDeliveryReasons");
  const ids: string[] = [];
  let now = 0;
  await waitForStructuredInitialMessage({
    operationStatus: async (id: string) => {
      ids.push(id);
      if (ids.length === 2) throw new Error("status read unavailable");
      if (ids.length === 3) return null;
      return { receipt: ids.length === 1 ? { status,
        reason: variant === "settlement" ? SEND_UNVERIFIED_REASON : DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR } : { status: "delivered" } };
    },
  } as unknown as Parameters<typeof waitForStructuredInitialMessage>[0], "initial", { now: () => now, sleep: async ms => { now += ms; } });
  expect(ids).toEqual(["initial", "initial", "initial", "initial"]);
});
