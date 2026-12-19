import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { procBackend } from "@/lib/proc";

/* One small file per Viewer process that claims relay requests, so the
   runtime host's standby claimer (standby.ts) knows whether a Viewer is
   claiming right now, and since when none has been.

   A Viewer writes `claiming` when its pollers arm and `stopped` when they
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
const markerFile = (pid: number) => path.join(claimersDirectory(), `${pid}.json`);

function write(marker: ClaimerMarker): void {
  const file = markerFile(marker.pid);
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

export function readClaimerMarkers(): ClaimerMarker[] {
  let names: string[];
  try { names = fs.readdirSync(claimersDirectory()); }
  catch { return []; }
  const markers: ClaimerMarker[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const marker = parse(JSON.parse(fs.readFileSync(path.join(claimersDirectory(), name), "utf8")));
      if (marker && `${marker.pid}.json` === name) markers.push(marker);
    } catch { /* A file being replaced or removed is read on the next pass. */ }
  }
  return markers;
}

export const claimerAlive = (marker: Pick<ClaimerMarker, "pid" | "identity">): boolean =>
  procBackend.processIdentity(marker.pid) === marker.identity;

/** Markers of processes that are gone, older than `retainMs`, carry no information. */
export function pruneClaimerMarkers(now: number, retainMs: number, alive = claimerAlive): void {
  for (const marker of readClaimerMarkers()) {
    if (marker.pid === process.pid || alive(marker) || now - marker.at <= retainMs) continue;
    try { fs.rmSync(markerFile(marker.pid), { force: true }); } catch { /* retried on the next prune */ }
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
    globalMarker.__llvRelayClaimerMarker = marker;
    write(marker);
  } catch (error) {
    console.warn("[external relay] claimer marker not written", error instanceof Error ? error.name : "unknown");
  }
}
export function markViewerClaiming(now = Date.now()): void { mark("claiming", now); }
/** Only a process that marked itself claiming records its stop. */
export function markViewerStopped(now = Date.now()): void {
  if (globalMarker.__llvRelayClaimerMarker?.state === "claiming") mark("stopped", now);
}
