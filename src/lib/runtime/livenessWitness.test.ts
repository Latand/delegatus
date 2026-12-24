import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { livenessWitnessHolds, parseLivenessWitness, transcriptStamp, type LivenessWitness } from "./livenessWitness";

test("a witness holds until a transcript or a process it names is another one", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-liveness-witness-"));
  try {
    const transcript = path.join(directory, "turn.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    const witness = (): LivenessWitness => ({ settled: true, transcripts: [[transcript, transcriptStamp(transcript)!]], processes: [[71, "71:1000"], [72, null]] });
    const identities = new Map([[71, "71:1000"]]);
    const holds = (held: LivenessWitness | undefined) => livenessWitnessHolds(held, pid => identities.get(pid) ?? null);
    const first = witness();
    expect(holds(first)).toBe(true);
    expect(holds(undefined)).toBe(false);
    expect(holds({ ...first, settled: false })).toBe(false);
    identities.set(71, "71:2000");
    expect(holds(first)).toBe(false);
    identities.delete(71);
    expect(holds(first)).toBe(false);
    identities.set(71, "71:1000").set(72, "72:1000");
    expect(holds(first)).toBe(false);
    identities.delete(72);
    expect(holds(first)).toBe(true);
    fs.appendFileSync(transcript, "{}\n");
    expect(holds(first)).toBe(false);
    const grown = witness();
    expect(holds(grown)).toBe(true);
    fs.rmSync(transcript);
    expect(holds(grown)).toBe(false);
    // More of them than a poll should stat is a build, never a guess.
    expect(holds({ settled: true, transcripts: [], processes: Array.from({ length: 513 }, () => [72, null]) })).toBe(false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a witness crosses the worker's frame whole, and a malformed one is none", () => {
  const witness: LivenessWitness = { settled: true, transcripts: [["/sessions/a.jsonl", "1:2:3"]], processes: [[71, "71:1000"], [72, null]] };
  expect(parseLivenessWitness(JSON.stringify(witness))).toEqual(witness);
  for (const text of ["", "null", "[]", "{}", JSON.stringify({ ...witness, settled: 1 }), JSON.stringify({ ...witness, transcripts: [["/a"]] }),
    JSON.stringify({ ...witness, processes: [["71", null]] }), JSON.stringify({ settled: true, transcripts: [] })]) expect(parseLivenessWitness(text)).toBeUndefined();
});
