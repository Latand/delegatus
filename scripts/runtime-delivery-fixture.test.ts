import { expect, test } from "bun:test";
import { deliveryFixtureHash, requirePairedFixture, retirementFixtureHash } from "./runtime-delivery-fixture";

test("paired trials require matching registry, journal receipts and scripted order", () => {
  const registry = { entries: { target: { status: "idle" } } };
  const events = [["admit", "first"], ["wait", 250], ["wake", "second"]];
  const hash = deliveryFixtureHash(registry, [{ status: "queued" }], events);
  expect(() => requirePairedFixture(hash, deliveryFixtureHash(structuredClone(registry), [{ status: "queued" }], events))).not.toThrow();
  const paired = (directory: string, cursor = 10, count = 2, driver = "paging") => {
    const hosts = Array.from({ length: count }, (_, index) => ({ artifactPath: directory + "/" + index, eventCursor: cursor }));
    const child = retirementFixtureHash(hosts, directory, driver, "paging");
    return deliveryFixtureHash(registry, [{ status: "queued" }], [...events, ["retirement", child]]);
  };
  requirePairedFixture(paired("/fixture/a"), paired("/fixture/b"));
  for (const changed of [paired("/fixture/b", 11), paired("/fixture/b", 10, 3), paired("/fixture/b", 10, 2, "changed")]) {
    expect(() => requirePairedFixture(paired("/fixture/a"), changed)).toThrow("paired delivery workloads differ");
  }
  for (const changed of [
    deliveryFixtureHash({ entries: {} }, [{ status: "queued" }], events),
    deliveryFixtureHash(registry, [{ status: "delivering" }], events),
    deliveryFixtureHash(registry, [{ status: "queued" }], [...events].reverse()),
    deliveryFixtureHash(registry, [{ status: "queued" }], [["admit", "first"], ["wait", 251], ["wake", "second"]]),
  ]) expect(() => requirePairedFixture(hash, changed)).toThrow("paired delivery workloads differ");
});
