import fs from "node:fs";

import { procBackend } from "@/lib/proc";

/** What a projection's turn verdicts were read from. A verdict comes from a live
    transcript and a live process, and neither moves a store when it changes. */
export interface LivenessWitness {
  /** False when some verdict also depended on the clock or on CPU use. */
  settled: boolean;
  transcripts: Array<[path: string, stamp: string]>;
  processes: Array<[pid: number, identity: string | null]>;
}

/** Checking a witness costs one stat and one identity read per live host. */
const WITNESS_MAX = 512;

export const newLivenessWitness = (): LivenessWitness => ({ settled: true, transcripts: [], processes: [] });

export function transcriptStamp(pathname: string): string | null {
  try {
    const stat = fs.statSync(pathname);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch { return null; }
}

/** Whether every transcript and process still is what the verdicts were read from. */
export function livenessWitnessHolds(witness: LivenessWitness | undefined,
  identityOf: (pid: number) => string | null = pid => procBackend.pidAlive(pid) ? procBackend.processIdentity(pid) : null): boolean {
  return witness !== undefined && witness.settled && witness.transcripts.length + witness.processes.length <= WITNESS_MAX
    && witness.transcripts.every(([pathname, stamp]) => transcriptStamp(pathname) === stamp)
    && witness.processes.every(([pid, identity]) => identityOf(pid) === identity);
}

export function parseLivenessWitness(text: string): LivenessWitness | undefined {
  try {
    const value = JSON.parse(text) as Partial<LivenessWitness> | null;
    const pairs = (list: unknown, valid: (key: unknown, held: unknown) => boolean) =>
      Array.isArray(list) && list.every(row => Array.isArray(row) && row.length === 2 && valid(row[0], row[1]));
    return value && typeof value.settled === "boolean"
      && pairs(value.transcripts, (key, held) => typeof key === "string" && typeof held === "string")
      && pairs(value.processes, (key, held) => Number.isSafeInteger(key) && (held === null || typeof held === "string"))
      ? value as LivenessWitness : undefined;
  } catch { return undefined; }
}
