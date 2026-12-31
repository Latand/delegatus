import { expect, test } from "bun:test";

import base from "./toolDefinitions.machine.json";
import { emittedSizes, machineContract } from "./toolDefinitions.fixture";

/* A seat loads these five definitions every time it takes over (#5763). The
   aim was 60 000 bytes; the rules a caller needs beside each field, and the
   24 091 bytes of schema under them, do not fit in it. The ceiling holds what
   was reached, down from 98 681. */
const BUDGET_BYTES = 86_000;
const total = (sizes: Record<string, number>) => Object.values(sizes).reduce((sum, size) => sum + size, 0);

test("the five long tool definitions stay within their byte budget as a client receives them", async () => {
  const sizes = await emittedSizes();
  expect({ sizes, over: Math.max(0, total(sizes) - BUDGET_BYTES) }).toEqual({ sizes, over: 0 });
}, 30_000);

test("a text that grows past the budget is measured as over it", async () => {
  const spare = BUDGET_BYTES - total(await emittedSizes());
  expect(total(await emittedSizes(spare + 1))).toBe(BUDGET_BYTES + 1);
}, 60_000);

/* `toolDefinitions.machine.json` matches the revision before the texts were
   shortened, read with this fixture. That revision had no `registerActionTools`
   to list the act scope with; only that extraction in observer/http.ts was added.
   Change it only with a schema, validator or refusal that is meant to change:
   print `await machineContract()` and copy the digests that moved. */
test("shortening the texts left schemas and refusals as they were", async () => {
  expect(await machineContract()).toEqual(base);
});
