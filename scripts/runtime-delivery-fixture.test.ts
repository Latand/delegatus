import { expect, test } from "bun:test";
import { deliveryFixtureHash, requirePairedFixture } from "./runtime-delivery-fixture";

test("paired trials require matching registry, journal receipts and scripted order", () => {
  const registry = { entries: { target: { status: "idle" } } };
  const events = [["admit", "first"], ["wait", 250], ["wake", "second"]];
  const hash = deliveryFixtureHash(registry, [{ status: "queued" }], events);
  expect(() => requirePairedFixture(hash, deliveryFixtureHash(structuredClone(registry), [{ status: "queued" }], events))).not.toThrow();
  for (const changed of [
    deliveryFixtureHash({ entries: {} }, [{ status: "queued" }], events),
    deliveryFixtureHash(registry, [{ status: "delivering" }], events),
    deliveryFixtureHash(registry, [{ status: "queued" }], [...events].reverse()),
    deliveryFixtureHash(registry, [{ status: "queued" }], [["admit", "first"], ["wait", 251], ["wake", "second"]]),
  ]) expect(() => requirePairedFixture(hash, changed)).toThrow("paired delivery workloads differ");
});
