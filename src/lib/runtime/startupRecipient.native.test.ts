import { setDefaultTimeout, test } from "bun:test";
import { addressedRecipientCases, addressedRecipientSocket } from "./startupRecipient.fixture";

setDefaultTimeout(60_000);

test.skipIf(process.platform === "win32")("a live host receives its original HTTP send while startup keeps retrying after pipeline progress",
  () => addressedRecipientSocket("live", "census", "dispatch-retry-pipeline"));

test.skipIf(process.platform === "win32")("a live host receives its original HTTP send once while the startup census never completes",
  () => addressedRecipientSocket("live", "census", "dispatch-stalled-pipeline"));

test.skipIf(process.platform === "win32")("startup drains an admitted HTTP send once to the live seat after its epoch changes",
  () => addressedRecipientSocket("live", "census", "dispatch-refresh-seat"));

for (const { phase, race } of addressedRecipientCases("live"))
  test.skipIf(process.platform === "win32")(`addressed live recovery delivers the original HTTP operation to its socket transcript before the ${phase} (${race})`,
    () => addressedRecipientSocket("live", phase, race));
