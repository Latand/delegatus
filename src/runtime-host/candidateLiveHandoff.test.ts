import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { candidateHandoffAdopted, candidateHandoffAtFence, candidateHandoffCensus, readCandidateHandoffRows } from "./candidateLiveHandoff";

test("handoff proves the same live registry rows moved beyond the predecessor's claim", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-handoff-"));
  const db = new Database(path.join(directory, "agent-registry.sqlite"));
  try {
    db.exec("CREATE TABLE registry_hot_rows (collection TEXT, row_key TEXT PRIMARY KEY, value_json TEXT)");
    const upsert = db.query("INSERT OR REPLACE INTO registry_hot_rows VALUES ('entries', ?, ?)");
    const put = (key: string, claimEpoch: number, claimOwner: string, pid: number, pending = false) => upsert.run(key, JSON.stringify({
      claimEpoch, claimOwner, status: "live", pendingAction: pending ? "handoff" : null,
      structuredHost: { writerClaimEpoch: claimEpoch, process: { pid, startIdentity: "fixture-start" },
        ...(pending ? { releaseHandoffClaimEpoch: claimEpoch } : {}) },
    }));
    put("first", 3, "previous", 10);
    put("ended", 7, "previous", 11);
    const read = () => readCandidateHandoffRows(directory, true);
    const initial = candidateHandoffCensus(read(), row => row.pid === 10);
    expect(initial).toEqual({ first: 3 });
    put("joined", 1, "previous", 12, true);
    const census = candidateHandoffAtFence(initial, read());
    expect(census).toEqual({ first: 3, joined: 1 });
    const owns = (owner: string) => owner === "successor";
    put("another", 2, "successor", 14);
    put("first", 3, "successor", 10);
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 2, completed: 0 });
    put("first", 4, "successor", 10);
    put("joined", 2, "previous", 12);
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 2, completed: 1 });
    put("joined", 2, "successor", 12);
    expect(candidateHandoffAdopted(census, read(), owns)).toEqual({ total: 2, completed: 2 });
  } finally { db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
