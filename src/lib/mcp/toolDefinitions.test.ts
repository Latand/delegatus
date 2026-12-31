import { expect, test } from "bun:test";

import base from "./toolDefinitions.machine.json";
import { budgetedDefinitions, machineContract } from "./toolDefinitions.fixture";

/* A seat loads these five definitions every time it takes over (#5763). */
const BUDGET_BYTES = 60_000;

test("the five long tool definitions stay within their byte budget as a client receives them", async () => {
  const sizes = Object.fromEntries((await budgetedDefinitions()).map(tool => [tool.name, Buffer.byteLength(JSON.stringify(tool))]));
  const total = Object.values(sizes).reduce((sum, size) => sum + size, 0);
  expect({ sizes, over: Math.max(0, total - BUDGET_BYTES) }).toEqual({ sizes, over: 0 });
});

/* `toolDefinitions.machine.json` was taken before the texts were shortened.
   Change it only with a schema, validator or refusal that is meant to change:
   print `await machineContract()` and copy the digests that moved. */
test("shortening the texts left schemas and refusals as they were", async () => {
  expect(await machineContract()).toEqual(base);
});
