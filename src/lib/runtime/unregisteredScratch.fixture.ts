import { AttemptTempStore } from "./attemptTempRetention";
import { removeTreeWithinAttemptBudget } from "./attemptTempRemoval";
import { sweepUnregisteredScratch } from "./unregisteredScratch";
import type { ProcessScan } from "../tempSweep";

/** A pass whose recursive delete dies with the process: the original name is
 * already a tombstone when the process exits, and no outcome row is written. */
const permissionRetry = process.argv[2] === "--hold-at-permission-retry";
if (permissionRetry || process.argv[2] === "--crash-mid-delete") {
  const store = new AttemptTempStore();
  const empty: ProcessScan = { ownNamespace: null, processes: [] };
  const holder: ProcessScan = permissionRetry ? await Bun.stdin.json() : empty;
  let claimed = false;
  const report = await sweepUnregisteredScratch(store, {
    mode: "on", now: () => Number(process.argv[3]),
    scan: () => claimed ? holder : empty,
    references: async () => true, availableBytes: () => 400e9, lanes: () => () => false, attributable: () => false,
    remove: (directory, started, _run, identity, cpu) => removeTreeWithinAttemptBudget(directory, started,
      (async () => {
        if (!permissionRetry) process.exit(137);
        claimed = true;
        throw Object.assign(new Error("permission denied"), { stderr: "DELEGATUS_RM_CODE:EACCES" });
      }) as never, identity, cpu),
  });
  store.close();
  console.log(JSON.stringify(report));
  process.exit(permissionRetry ? 0 : 1);
}
