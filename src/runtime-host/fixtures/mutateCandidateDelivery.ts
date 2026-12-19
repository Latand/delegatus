/* Invoked by the hosted check after release B has exited and before the gate
   reads its final evidence. Only the gate's private registry is writable. */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

import { SEND_UNRECORDED_REASON } from "@/lib/runtime/sendSettlement";

const args = process.argv.slice(2);
const root = args[args.indexOf("--root") + 1];
const registry = args[args.indexOf("--registry") + 1];
// The test preload creates a repetition directory beneath the workflow's temp root.
const ownedTemp = process.env.LLV_CANDIDATE_CASE_TMP;
if (!args.includes("--root") || !args.includes("--registry") || !root || !registry
    || !path.basename(root).startsWith("llv-candidate-performance-")
    || !ownedTemp || !fs.realpathSync(root).startsWith(`${fs.realpathSync(ownedTemp)}${path.sep}`)
    || path.join(root, "state") !== process.env.LLV_STATE_DIR
    || fs.realpathSync(registry) !== path.join(root, "state", "agent-registry.sqlite")) {
  throw new Error("the mutation needs the isolated candidate gate registry");
}

// The dead recipients have settled by the end of the handover. Impose the
// same terminal write on one still-open synthetic reservation.
const db = new Database(registry, { readwrite: true, create: false });
try {
  const row = db.query<{ row_key: string }, [string]>(`UPDATE registry_rows
    SET value_json=json_set(value_json,'$.state','failed','$.error',?)
    WHERE collection='heldDeliveries' AND row_key=(
      SELECT row_key FROM registry_hot_rows WHERE collection='heldDeliveries'
        AND row_key GLOB 'performance-delivery-[0-9]*' AND json_extract(value_json,'$.state')='held'
      ORDER BY row_key LIMIT 1
    ) RETURNING row_key`).get(SEND_UNRECORDED_REASON);
  if (!row) throw new Error("no hot synthetic held delivery to mutate");
} finally {
  db.close();
}
