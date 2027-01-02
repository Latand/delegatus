import { activeDrain } from "@/lib/selfUpdate/drain";
import { isStagingMode } from "@/lib/staging";
import { releaseBusyDetail } from "./busyDetail";
import { relayClaimCapabilities } from "./claimCapabilities";
import { pruneClaimerMarkers, readClaimerMarkers, type ClaimerMarker } from "./claimers";
import { ExternalRelayError, relayCall } from "./client";
import { relayRequestDeadline } from "./deadline";
import type { ExternalRelayCompletion } from "./protocol";
import { completeRelayRequest } from "./relayCompletion";
import { stat } from "node:fs/promises";
import { externalRelayFile, readRelayStoreAsync, type PairedRelay } from "./store";

/* The runtime host's standby claimer (docs/design/relay-request-deadline.md
   §4.5, incident 2026-12-14).

   A release succession stops every Viewer process before the next one starts
   its pollers: the launcher stops the old Viewer, relaunches, and the new
   Viewer polls only once its controllers start, which took about 100 s in
   the incident. The relay service keeps a request queued for a claim only
   inside its own window (120 s from creation), so a slow start left requests
   to the service's generic fallback. The runtime host starts before the
   Viewer and outlives Viewer restarts, so it claims while no Viewer does and
   declines each request `busy` with the reason at once. It never runs a
   request: the claim, the decline, nothing else.

   It claims only while the claimer markers (claimers.ts) prove a gap: some
   Viewer claimed and has stopped or died, no live Viewer claims now, and that
   ended at most STANDBY_MAX_GAP_MS ago. Without any marker (a Viewer release
   older than this one) it stays idle, which is the behaviour before it. */

/** The launcher gives a start 10 minutes; a gap longer than that is not a restart. */
export const STANDBY_MAX_GAP_MS = 10 * 60_000;
/** Short claims bound how long the standby still holds one after a Viewer arms. */
export const STANDBY_CLAIM_WAIT_S = 5;
export const STANDBY_IDLE_MS = 2_000;
const STANDBY_ERROR_BACKOFF_MS = 5_000;
const STANDBY_EMPTY_CLAIM_PAUSE_MS = 250;
const STANDBY_REJECTED_BACKOFF_MS = 60_000;

export type StandbyGate = "viewer" | "gap" | "unknown" | "expired";
export function standbyGate(markers: readonly ClaimerMarker[], now: number): StandbyGate {
  if (!markers.length) return "unknown";
  let ended = -Infinity;
  for (const marker of markers) {
    if (marker.state === "claiming") return "viewer";
    ended = Math.max(ended, marker.at);
  }
  return now - ended <= STANDBY_MAX_GAP_MS ? "gap" : "expired";
}

type ClaimResult = { status: number; body: { request?: unknown } | null };
export type StandbyPorts = {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  relays(): Promise<PairedRelay[]>;
  markers(): ClaimerMarker[] | Promise<ClaimerMarker[]>;
  drainHeld(): boolean;
  claim(relay: PairedRelay, body: unknown, signal: AbortSignal, timeoutMs: number): Promise<ClaimResult>;
  complete(relay: PairedRelay, requestId: string, body: ExternalRelayCompletion, until: () => number): Promise<{ delivery: string }>;
  prune(now: number): void | Promise<void>;
  log(event: string, fields?: Record<string, unknown>): void;
};

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  timer.unref?.();
  signal.addEventListener("abort", done, { once: true });
});

export function defaultStandbyPorts(): StandbyPorts {
  // Relay settings are atomically replaced. Keep one snapshot per standby.
  let snapshot: { revision: string; relays: PairedRelay[] } | undefined;
  return {
    now: () => Date.now(),
    sleep,
    relays: async () => {
      const file = externalRelayFile("relays");
      const info = await stat(file, { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!info) { snapshot = undefined; return []; }
      const revision = `${file}:${info.ino}:${info.mtimeNs}`;
      if (snapshot?.revision !== revision) snapshot = { revision, relays: (await readRelayStoreAsync()).relays };
      return snapshot.relays;
    },
    markers: readClaimerMarkers,
    drainHeld: () => !!activeDrain(),
    claim: (relay, body, signal, timeoutMs) => relayCall<{ request?: unknown }>(relay.api_base, "/requests/claim", "POST", body, relay.credential, {
      signal, timeoutMs, detailedErrors: true, maxBytes: relay.limits.max_response_bytes,
    }),
    complete: (relay, requestId, body, until) => completeRelayRequest(relay, requestId, body, until),
    prune: now => pruneClaimerMarkers(now, STANDBY_MAX_GAP_MS),
    log: (event, fields) => console.info(`[relay standby] ${event}`, fields ?? {}),
  };
}

/** The slots the Viewer would offer with nothing running: the service then
    hands the standby every queued request it would hand the Viewer. */
export const standbySlots = (relay: PairedRelay) => relay.targets
  .filter(target => target.enabled && target.engine && target.model && target.concurrency > 0)
  .map(target => ({ target_id: target.id, free: target.concurrency }));

/** Completes one claimed request `declined` / `busy` with the release's reason.
    Also used by a stopping Viewer for a claim that returned after its stop. */
export async function declineClaimBusy(
  relay: PairedRelay,
  raw: unknown,
  detail: string,
  ports: Pick<StandbyPorts, "complete" | "now" | "log"> = defaultStandbyPorts(),
  standby?: AbortSignal,
): Promise<string> {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const requestId = value.request_id, leaseId = value.lease_id;
  if (typeof requestId !== "string" || typeof leaseId !== "string" || !requestId || !leaseId) {
    ports.log("claim without a lease", { relay: relay.id.slice(0, 8) });
    return "invalid";
  }
  const deadline = relayRequestDeadline(raw, ports.now());
  const body: ExternalRelayCompletion = { lease_id: leaseId, outcome: "declined", reason: "busy", detail, retry_after_s: null };
  try {
    // A stopping generation finishes its attempt, including the first one
    // for a late assignment. Only a running standby schedules further retries.
    const sent = await ports.complete(relay, requestId, body, () => standby && !standby.aborted ? deadline.at : 0);
    ports.log("declined busy", { request: requestId.slice(0, 8), detail, delivery: sent.delivery });
    return sent.delivery;
  } catch (error) {
    ports.log("decline failed", { request: requestId.slice(0, 8), error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}

async function claimOnce(relay: PairedRelay, ports: StandbyPorts, signal: AbortSignal): Promise<void> {
  const slots = standbySlots(relay);
  if (!slots.length) return ports.sleep(STANDBY_IDLE_MS, signal);
  const waitS = Math.min(STANDBY_CLAIM_WAIT_S, relay.limits.max_wait_s);
  const body = { wait_s: waitS, ...relayClaimCapabilities(relay), slots };
  let result: ClaimResult;
  try {
    // Stopping cancels local waits only. A sent POST can already own a lease.
    const timeoutMs = (waitS + 15) * 1000;
    result = await ports.claim(relay, body, AbortSignal.timeout(timeoutMs), timeoutMs);
  } catch (error) {
    if (signal.aborted) return;
    const status = error instanceof ExternalRelayError ? error.status : 0;
    ports.log("claim failed", { relay: relay.id.slice(0, 8), status });
    const wait = status === 401 || status === 426 ? STANDBY_REJECTED_BACKOFF_MS
      : status === 429 && error instanceof ExternalRelayError
        ? Math.min(60, Math.max(1, error.retryAfterSeconds ?? 5)) * 1000
        : STANDBY_ERROR_BACKOFF_MS;
    return ports.sleep(wait, signal);
  }
  // A claim the service answered is served even when a Viewer armed meanwhile:
  // the lease is this process's, and only it can complete the request.
  if (result.status === 200 && result.body?.request)
    await declineClaimBusy(relay, result.body.request, releaseBusyDetail(ports.drainHeld()), ports, signal);
  // A service that answers an empty claim at once must not turn this into a spin.
  else await ports.sleep(STANDBY_EMPTY_CLAIM_PAUSE_MS, signal);
}

/** Runs until `signal` aborts. Never throws. */
export async function runRelayStandby(signal: AbortSignal, ports: StandbyPorts = defaultStandbyPorts()): Promise<void> {
  let gate: StandbyGate | null = null;
  let prunedAt = -Infinity;
  const pending = new Map<string, Promise<void>>();
  let wake: (() => void) | undefined;
  while (!signal.aborted) {
    try {
      const now = ports.now();
      const markers = await ports.markers();
      const next = standbyGate(markers, now);
      if (next !== gate) ports.log(next === "gap" ? "claiming while no Viewer claims" : "idle", { gate: next });
      gate = next;
      if (now - prunedAt >= STANDBY_MAX_GAP_MS) { prunedAt = now; await ports.prune(now); }
      if (gate !== "gap") { await ports.sleep(STANDBY_IDLE_MS, signal); continue; }
      const relays = (await ports.relays()).filter(relay => !relay.paused);
      if (signal.aborted) break;
      // A Viewer may have started while the settings read was pending.
      if (standbyGate(await ports.markers(), ports.now()) !== "gap" || signal.aborted) continue;
      if (!relays.length) { await ports.sleep(STANDBY_IDLE_MS, signal); continue; }
      // Each pairing gets one outstanding claim, completion or backoff.
      // Wake on the first free slot and periodically discover new pairings.
      // A single wake callback avoids stacking listeners on slow completions.
      for (const relay of relays) {
        if (signal.aborted || pending.has(relay.id)) continue;
        const task = claimOnce(relay, ports, signal).catch(async error => {
          ports.log("pairing failed", { relay: relay.id.slice(0, 8), error: error instanceof Error ? error.name : "unknown" });
          await ports.sleep(STANDBY_ERROR_BACKOFF_MS, signal);
        }).finally(() => { pending.delete(relay.id); wake?.(); });
        pending.set(relay.id, task);
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, STANDBY_IDLE_MS);
        timer.unref();
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined;
    } catch (error) {
      ports.log("pass failed", { error: error instanceof Error ? error.name : "unknown" });
      await ports.sleep(STANDBY_ERROR_BACKOFF_MS, signal);
    }
  }
  await Promise.allSettled(pending.values());
}

/** The runtime host owns this loop only while it holds its fence. */
export async function startRelayStandby(controller: AbortController): Promise<void> {
  if (isStagingMode() || controller.signal.aborted) return;
  await runRelayStandby(controller.signal);
}
