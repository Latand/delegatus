import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { procBackend } from "@/lib/proc";

/* One small file per Viewer process that claims relay requests, so the
   runtime host's standby claimer (standby.ts) knows whether a Viewer is
   claiming right now, and since when none has been.

   A Viewer writes `claiming` at its first claim and `stopped` when they
   stop (demotion, a launcher stop). A Viewer killed before it could write
   `stopped` leaves `claiming` behind, and the process identity tells the
   standby that it is gone. Each process writes only its own file, so a
   demoted generation never overwrites its successor's. */
export type ClaimerMarker = {
  v: 1;
  pid: number;
  identity: string;
  state: "claiming" | "stopped";
  at: number;
};

export const claimersDirectory = () => statePath("external-relay", "claimers");
// Separate incarnations of the same pid. A late prune or death observation
// must never replace a new process's marker.
const markerFile = ({ pid, identity }: ClaimerMarker) => path.join(claimersDirectory(),
  `${pid}-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}.json`);

function write(marker: ClaimerMarker): void {
  const file = markerFile(marker);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const parse = (value: unknown): ClaimerMarker | null => {
  if (!value || typeof value !== "object") return null;
  const marker = value as Record<string, unknown>;
  return marker.v === 1 && Number.isSafeInteger(marker.pid) && (marker.pid as number) > 0
    && typeof marker.identity === "string" && marker.identity.length > 0
    && (marker.state === "claiming" || marker.state === "stopped")
    && typeof marker.at === "number" && Number.isFinite(marker.at)
    ? marker as ClaimerMarker : null;
};

export const claimerAlive = (marker: Pick<ClaimerMarker, "pid" | "identity">): boolean =>
  procBackend.processIdentity(marker.pid) === marker.identity;

/** Persist the first observed death. A restart of the runtime host must not
 * renew the standby window, nor may pruning use the original startup time. */
export async function readClaimerMarkers(now = Date.now()): Promise<ClaimerMarker[]> {
  const names = await fs.promises.readdir(claimersDirectory()).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const markers: ClaimerMarker[] = [];
  for (const name of names) {
    if (!/^\d+-[a-f0-9]{16}\.json$/.test(name)) continue;
    const file = path.join(claimersDirectory(), name);
    const raw = await fs.promises.readFile(file, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (raw === null) continue;
    const marker = parse(JSON.parse(raw));
    if (!marker || markerFile(marker) !== file) throw new Error("invalid relay claimer marker");
    if (marker.state === "claiming" && !claimerAlive(marker)) {
      marker.state = "stopped";
      marker.at = now;
      write(marker);
    }
    markers.push(marker);
  }
  return markers;
}

export async function pruneClaimerMarkers(now: number, retainMs: number): Promise<void> {
  for (const marker of await readClaimerMarkers(now)) {
    if (marker.state === "stopped" && now - marker.at > retainMs && !claimerAlive(marker))
      await fs.promises.rm(markerFile(marker), { force: true });
  }
}

/* Next can load this module more than once in one Viewer; the poller keeps its
   controller on globalThis for the same reason. */
const globalMarker = globalThis as typeof globalThis & { __llvRelayClaimerMarker?: ClaimerMarker };
/** Never throws: a marker that cannot be written leaves the standby idle, as before it existed. */
function mark(state: ClaimerMarker["state"], now: number): void {
  try {
    const identity = globalMarker.__llvRelayClaimerMarker?.identity ?? procBackend.processIdentity(process.pid);
    if (!identity) return;
    const marker: ClaimerMarker = { v: 1, pid: process.pid, identity, state, at: now };
    write(marker);
    globalMarker.__llvRelayClaimerMarker = marker;
  } catch (error) {
    console.warn("[external relay] claimer marker not written", error instanceof Error ? error.name : "unknown");
  }
}
export function markViewerClaiming(now = Date.now()): void {
  if (globalMarker.__llvRelayClaimerMarker?.state !== "claiming") mark("claiming", now);
}
/** Only a process that marked itself claiming records its stop. */
export function markViewerStopped(now = Date.now()): void {
  if (globalMarker.__llvRelayClaimerMarker?.state === "claiming") mark("stopped", now);
}
