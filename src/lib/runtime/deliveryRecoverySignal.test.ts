import { expect, test } from "bun:test";

import { registerDeliveryRecoveryTick, requestDeliveryRecoveryTick } from "./deliveryRecoverySignal";

test("delivery recovery signals coalesce concurrent requests", async () => {
  let calls = 0;
  const unregister = registerDeliveryRecoveryTick(async () => { calls += 1; });

  requestDeliveryRecoveryTick();
  requestDeliveryRecoveryTick();
  await Promise.resolve();
  await Promise.resolve();

  expect(calls).toBe(1);
  unregister();
});

test("a route bundle realm reaches the instrumentation delivery recovery exactly once", async () => {
  const legacyHost = globalThis as typeof globalThis & { __llvDeliveryRecoverySignal?: unknown };
  delete legacyHost.__llvDeliveryRecoverySignal;
  const instrumentation: typeof import("./deliveryRecoverySignal") = await import(
    "./deliveryRecoverySignal.ts?realm=instrumentation" as string
  );
  let calls = 0;
  const unregister = instrumentation.registerDeliveryRecoveryTick(async () => { calls += 1; });
  try {
    delete legacyHost.__llvDeliveryRecoverySignal;
    const route: typeof import("./deliveryRecoverySignal") = await import(
      "./deliveryRecoverySignal.ts?realm=route" as string
    );
    route.requestDeliveryRecoveryTick();
    route.requestDeliveryRecoveryTick();
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toBe(1);
  } finally {
    unregister();
  }
});
