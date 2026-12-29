import { parentPort, workerData } from "node:worker_threads";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";

// Use the same guarded connection, startup authority and writer admission as
// the installer. This connection cannot import a registry or start a repair.
const unavailable = (): never => { throw new Error("registry index preparation requires an existing store"); };
const store = new SqliteAgentRegistryStore(workerData, {
  existingWriter: true, initialSnapshot: unavailable, normalize: unavailable,
});
try { await store.prepareWorktreeProtectionIndexes(); }
finally { store.close(); }
parentPort!.postMessage("directory-indexes-ready");
