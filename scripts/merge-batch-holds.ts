import "../src/lib/state/owner/tool";
import { statePath } from "../src/lib/configDir";
import { indexHeldPullRequests } from "../src/lib/forge/resolve";
import { isStoredPipeline, PIPELINES_SCHEMA_VERSION } from "../src/lib/pipelines/storedRecord";
import type { Pipeline } from "../src/lib/pipelines/types";
import { SqliteStateCollection } from "../src/lib/state/sqliteStateStore";

// Only this interpreter sees the installation binding. Open an existing
// registry read-only and refuse a held row we cannot interpret.
const [repository, ...numbers] = process.argv.slice(2);
if (!repository || !process.env.LLV_STATE_DIR) throw new Error("Missing pipeline authority");
const registry = new SqliteStateCollection<Pipeline>(statePath("state.sqlite"), {
  collection: "pipelines", schemaVersion: PIPELINES_SCHEMA_VERSION, compatibleSchemaVersions: [6],
  readOnlyOpen: true, strictDecode: true, busyMessage: "pipeline state is busy",
  key: lane => lane.id, decode: value => isStoredPipeline(value) ? value : null, clone: structuredClone,
});
try {
  const held = indexHeldPullRequests(await registry.forgeSelection("holds", lane => lane.delivery));
  process.stdout.write(JSON.stringify(numbers.map(Number).filter(number => held?.(repository, number))));
} finally { registry.close(); }
