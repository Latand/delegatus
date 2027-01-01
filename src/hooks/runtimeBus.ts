"use client";

/**
 * Runtime event bus client (issue #25, slice one).
 *
 * One singleton per tab joins `GET /api/runtime/snapshot` with a
 * cursor-resumable SSE stream (`GET /api/runtime/stream?after=<snapshotSeq>`)
 * and applies events through the strict-revision reducer in `runtimeModel`.
 * It owns the client connection state machine (`live` / `reconnecting` /
 * `degraded` / `offline` plus the transient `resynced` note) and reuses the
 * proven logBus transport ladder: SSE first, a bounded snapshot poll fallback
 * when SSE stays down, and a periodic SSE retry from the fallback.
 *
 * Deterministic tests drive {@link createRuntimeBus} with injected transport
 * and timers; the app uses {@link getRuntimeBus}, a lazily-created singleton
 * wired to the real globals and gated by the landing-disabled flag so nothing
 * connects until the backend routes exist and the flag is turned on.
 */

import {
  applyEvent,
  emptyStore,
  installSnapshot,
  type ConnectionState,
  type RuntimeEnvelope,
  type RuntimeSnapshot,
  type RuntimeStore,
  type RuntimeWrites,
} from "@/components/runtime/runtimeModel";
import { activeDeliveryConversations, carryActiveDeliveries } from "@/components/runtime/activeDeliveries";
import type { RuntimeSubscription } from "./runtimeSubscriptions";
import { hiddenTrafficSuspended } from "@/lib/client/hiddenTraffic";
import { rolledBack, RUNTIME_PLANE_ABSENT } from "@/lib/runtime/flags";
import { openEventStream } from "@/lib/streamMux/client";

export type { RuntimeSubscription } from "./runtimeSubscriptions";

export const SNAPSHOT_URL = "/api/runtime/snapshot?view=summary";
export const STREAM_URL = "/api/runtime/stream";

/** Fired on `window` whenever the tab's SSE transport re-subscribes (connection
 *  returns to `live`). A draft's launch watch listens to reset its convergence
 *  window (issue #919): a reconnect means everything observed before it may be
 *  stale, so recovery timers restart instead of giving up. */
export const STREAM_RECONNECTED_EVENT = "llv:stream-reconnected";

/** No heartbeat/traffic for this long means the transport is silently dead. */
const HEARTBEAT_TIMEOUT_MS = 20_000;
/** Reconnect backoff: base doubles up to the ceiling. */
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 8_000;
/** After this long stuck reconnecting, drop to the bounded poll fallback. */
const DEGRADE_AFTER_MS = 15_000;
/** Degraded fallback poll cadence (Sol: ten-second fallback poll). */
const FALLBACK_POLL_MS = 10_000;
/** From the fallback, retry a live SSE this often. */
const SSE_RETRY_MS = 60_000;
/** Served nothing for this long → offline (Fable: toast only after >60s). */
const OFFLINE_AFTER_MS = 60_000;
/** How long the transient "resynced" note stays up. */
const RESYNCED_NOTE_MS = 6_000;
/** Publish accumulated store changes at most once per display frame. */
const SUBSCRIBER_NOTIFY_MS = 16;
/** A phone tab hidden this long stops its transport until it is visible again
    (#1994). Short flips — a glance at another app — keep the stream. */
export const HIDDEN_SUSPEND_MS = 30_000;

export interface RuntimeBusState {
  store: RuntimeStore;
  connection: ConnectionState;
  /** Timestamp (ms) of the last cursor-reset snapshot reload, else null. */
  resyncedAt: number | null;
  /** Timestamp (ms) of the last applied event or heartbeat, else null. */
  lastEventAt: number | null;
  /** False until start() runs with the flag on — the UI shows nothing live. */
  enabled: boolean;
  structuredHostsEnabled: boolean;
}

/** Minimal EventSource surface so tests can inject a fake. */
export interface EventSourceLike {
  onopen: ((this: unknown, ev: unknown) => void) | null;
  onerror: ((this: unknown, ev: unknown) => void) | null;
  onmessage: ((this: unknown, ev: { data: string; lastEventId?: string }) => void) | null;
  addEventListener(type: string, listener: (ev: { data: string; lastEventId?: string }) => void): void;
  close(): void;
}

/** A plain fetch-like function — narrower than `typeof fetch` (no `preconnect`)
 *  so tests can supply a simple mock. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The deployment carries no runtime plane at all. Distinct from every other
 *  transport failure: reconnecting cannot fix it, and a bus that kept claiming
 *  authority would leave every conversation `unresolved` forever. */
class RuntimePlaneAbsentError extends Error {}

/** Page visibility, injectable so tests can hide and show the tab. */
export interface VisibilityLike {
  /** Hidden on a device whose hidden tab stops its transport — a phone. A
      hidden desktop tab keeps the stream: its revisions drive the board feed
      behind the agent chimes and the title count (#1994). */
  hidden(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface RuntimeBusDeps {
  fetch: FetchLike;
  visibility?: VisibilityLike;
  createEventSource: (url: string) => EventSourceLike;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}

interface BufferedFrame {
  before: RuntimeStore;
  after: RuntimeStore;
  conversations: Set<string>;
  paths: Set<string>;
  operations: Set<string>;
  deliveries: Set<string>;
  flows: Set<string>;
  deployments: boolean;
}
export type RuntimeFrame = { readonly [K in keyof BufferedFrame]: BufferedFrame[K] extends Set<string> ? ReadonlySet<string> : BufferedFrame[K] };
type Listener = (frame?: RuntimeFrame) => void;
type Subscription = { listener: Listener };

export interface RuntimeBus {
  getState(): RuntimeBusState;
  subscribe(listener: Listener, interest?: RuntimeSubscription): () => void;
  /** Notified with the new files revision every time a `files.revision` event
   *  is applied — useFiles debounces a pure GET off this. */
  subscribeFilesRevision(listener: (revision: number) => void): () => void;
  start(): void;
  stop(): void;
  /** Force a fresh snapshot into the store on demand (dead-host Re-check, §5):
      a recovered host flips its axis and the projection clears the banner.
      Resolves `true` when a snapshot was installed, `false` on a failed fetch so
      the caller can surface the failure. The live stream is left untouched. */
  refresh(): Promise<boolean>;
}

export function createRuntimeBus(deps: RuntimeBusDeps): RuntimeBus {
  let state: RuntimeBusState = {
    store: emptyStore(),
    connection: "offline",
    resyncedAt: null,
    lastEventAt: null,
    enabled: false,
    structuredHostsEnabled: false,
  };

  const listeners = new Set<Subscription>();
  const activityListeners = new Set<Subscription>();
  const keyed = new Set<Subscription>();
  const byKey = new Map<string, Set<Subscription>>();
  let deliverySubscribers = 0;
  let pending: BufferedFrame | undefined;
  let invalidateAll = false;
  let generalQueued = false;
  const filesListeners = new Set<(revision: number) => void>();
  let emitQueued = false;

  let source: EventSourceLike | null = null;
  let generation = 0; // bumps on every teardown so stale callbacks no-op
  let joining = false;
  let hasSnapshot = false; // a full snapshot has been installed at least once
  let planeAbsent = false; // this deployment serves no runtime plane at all
  let reconnectAttempts = 0;
  let firstFailureAt: number | null = null;

  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let resyncedTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;
  let sseRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackEpoch = 0;
  let fallbackPollSerial = 0;
  let fallbackAppliedSerial = 0;

  /* Hidden-tab suspension (#1994). Snapshot reads in flight are aborted when
     the transport suspends, so a hidden tab stops downloading at once. */
  let suspended = false;
  let suspendTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeVisibility: (() => void) | null = null;
  const snapshotReads = new Set<AbortController>();

  function emit(general = true): void {
    if (!activityListeners.size && (!general || (!listeners.size && !keyed.size))) return;
    generalQueued ||= general;
    if (emitQueued) return;
    emitQueued = true;
    deps.setTimeout(() => {
      const frame = invalidateAll ? undefined : pending;
      const notify = new Set<Listener>();
      const collect = (group?: Set<Subscription>) => {
        if (group) for (const entry of group) notify.add(entry.listener);
      };
      collect(activityListeners);
      if (generalQueued) {
        collect(listeners);
        if (!frame) {
          collect(keyed);
        } else {
          const match = (prefix: string, ids: ReadonlySet<string>) => {
            for (const id of ids) collect(byKey.get(prefix + id));
          };
          match("conversation:", frame.conversations);
          match("artifact:", frame.paths);
          match("operation:", frame.operations);
          match("delivery:", frame.deliveries);
          match("flow:", frame.flows);
          if (frame.deployments) collect(byKey.get("deployments"));
        }
      }
      pending = undefined;
      generalQueued = invalidateAll = emitQueued = false;
      for (const listener of notify) listener(frame);
    }, SUBSCRIBER_NOTIFY_MS);
  }

  function recordActivity(at: number): void {
    if (state.lastEventAt === at) return;
    state = { ...state, lastEventAt: at };
    emit(false);
  }

  function setState(patch: Partial<RuntimeBusState>, writes?: RuntimeWrites): void {
    if (writes && patch.store) {
      const deliveries = carryActiveDeliveries(state.store, patch.store, writes);
      if (!invalidateAll && (listeners.size || activityListeners.size || keyed.size)) {
        pending ??= { before: state.store, after: patch.store, conversations: new Set(), paths: new Set(), operations: new Set(), deliveries: new Set(), flows: new Set(), deployments: false };
        pending.after = patch.store;
        if (writes.conversationId !== undefined) pending.conversations.add(writes.conversationId);
        if (writes.previousOwner !== undefined) {
          pending.conversations.add(writes.previousOwner);
          const path = state.store.sessions[writes.previousOwner]?.artifactPath;
          if (path) pending.paths.add(path);
        }
        if (writes.artifactPath) pending.paths.add(writes.artifactPath);
        if (writes.previousPath) pending.paths.add(writes.previousPath);
        if (writes.operationId !== undefined) pending.operations.add(writes.operationId);
        if (writes.flowId) pending.flows.add(writes.flowId);
        if (writes.deployments) pending.deployments = true;
        for (const id of deliveries) {
          // Two membership flips in this frame leave the dashboard reading unchanged.
          if (!pending.deliveries.delete(id)) pending.deliveries.add(id);
        }
      }
    } else if (listeners.size || keyed.size || activityListeners.size) {
      if (patch.store && deliverySubscribers) activeDeliveryConversations(patch.store);
      invalidateAll = true;
    }
    const previousConnection = state.connection;
    state = { ...state, ...patch };
    if (state.connection === "live" && previousConnection !== "live" && typeof window !== "undefined") {
      window.dispatchEvent(new Event(STREAM_RECONNECTED_EVENT));
    }
    emit();
  }

  function clearTimer(handle: ReturnType<typeof setTimeout> | null): null {
    if (handle) deps.clearTimeout(handle);
    return null;
  }

  function clearFallback(): void {
    fallbackEpoch += 1;
    if (fallbackTimer) deps.clearInterval(fallbackTimer);
    fallbackTimer = null;
    sseRetryTimer = clearTimer(sseRetryTimer);
  }

  function closeSource(): void {
    generation += 1;
    heartbeatTimer = clearTimer(heartbeatTimer);
    if (source) {
      try {
        source.close();
      } catch {
        /* ignore */
      }
    }
    source = null;
  }

  function armHeartbeat(): void {
    heartbeatTimer = clearTimer(heartbeatTimer);
    heartbeatTimer = deps.setTimeout(() => {
      // No traffic within the window: treat the transport as lost.
      onTransportLost();
    }, HEARTBEAT_TIMEOUT_MS);
  }

  function markOpen(): void {
    if (firstFailureAt === null && state.connection !== "live") setState({ connection: "live" });
    armHeartbeat();
  }

  function confirmHealthy(): void {
    reconnectAttempts = 0;
    firstFailureAt = null;
    markOpen();
  }

  /** Snapshot fetch that tells a plane-absent deployment (no runtime host in
      this deployment at all) apart from a declared host that is failing. */
  async function fetchSnapshot(): Promise<RuntimeSnapshot> {
    const controller = new AbortController();
    snapshotReads.add(controller);
    try {
      return await readSnapshot(controller.signal);
    } finally {
      snapshotReads.delete(controller);
    }
  }

  async function readSnapshot(signal: AbortSignal): Promise<RuntimeSnapshot> {
    const res = await deps.fetch(SNAPSHOT_URL, { headers: { accept: "application/json" }, signal });
    if (res.ok) return (await res.json()) as RuntimeSnapshot;
    if (res.status === 503) {
      let code: unknown = null;
      try {
        code = ((await res.json()) as { code?: unknown } | null)?.code ?? null;
      } catch {
        code = null;
      }
      if (code === RUNTIME_PLANE_ABSENT) throw new RuntimePlaneAbsentError("runtime plane absent");
    }
    throw new Error(`snapshot ${res.status}`);
  }

  /** Tear everything down and go inert. Shared by `stop()` and the plane-absent
      path so both leave exactly the same observable state. */
  function goInert(): void {
    closeSource();
    clearFallback();
    reconnectTimer = clearTimer(reconnectTimer);
    resyncedTimer = clearTimer(resyncedTimer);
    suspendTimer = clearTimer(suspendTimer);
    suspended = false;
    unsubscribeVisibility?.();
    unsubscribeVisibility = null;
    hasSnapshot = false;
    reconnectAttempts = 0;
    firstFailureAt = null;
    state = {
      store: emptyStore(),
      connection: "offline",
      resyncedAt: null,
      lastEventAt: null,
      enabled: false,
      structuredHostsEnabled: false,
    };
    if (deliverySubscribers) activeDeliveryConversations(state.store);
    invalidateAll = true;
    emit();
  }

  /**
   * The runtime routes answered that this deployment has no runtime plane.
   * The UI flag ships on, so a viewer without a runtime host lands here — and a bus that
   * stayed `enabled` with an empty store would make the plane authoritative
   * but blind, resolving every running conversation to `unresolved` (Send
   * disabled, Stop/kill/terminal hidden) for the life of the tab. Going inert
   * hands authority back to `file.proc`, i.e. the legacy path. Latched: the
   * answer is deployment configuration, not an outage, so remounting consumers
   * must not restart the join loop. A *declared* host that is merely down never
   * reaches here — that stays a reconnectable transport failure, and the
   * `unresolved` fail-safe keeps applying while its snapshot is outstanding.
   */
  function markPlaneAbsent(): void {
    planeAbsent = true;
    goInert();
  }

  function noteResynced(): void {
    setState({ resyncedAt: deps.now() });
    resyncedTimer = clearTimer(resyncedTimer);
    resyncedTimer = deps.setTimeout(() => {
      resyncedTimer = null;
      setState({ resyncedAt: null });
    }, RESYNCED_NOTE_MS);
  }

  /** Fetch a fresh snapshot and (re)open the stream from its seq. */
  async function join(afterCursorReset: boolean): Promise<void> {
    if (joining) return;
    joining = true;
    const myGen = generation;
    try {
      const snapshot = await fetchSnapshot();
      if (myGen !== generation) return; // superseded while awaiting
      const previousFiles = state.store.filesRevision;
      hasSnapshot = true;
      setState({
        store: installSnapshot(snapshot, state.store),
        lastEventAt: deps.now(),
        structuredHostsEnabled: snapshot.structuredHostsEnabled === true,
      });
      // The resumed stream starts AFTER this snapshot. Its files revisions
      // will not replay, so deliver their invalidation to the open board now.
      if (snapshot.filesRevision > previousFiles) {
        for (const listener of filesListeners) listener(snapshot.filesRevision);
      }
      if (afterCursorReset) noteResynced();
      openStream(snapshot.snapshotSeq);
    } catch (error) {
      if (error instanceof RuntimePlaneAbsentError) return markPlaneAbsent();
      if (myGen !== generation) return;
      onTransportLost();
    } finally {
      joining = false;
    }
  }

  function openStream(afterSeq: number): void {
    closeSource();
    const myGen = generation;
    const scope = state.store.workspaceCursor;
    const url = `${STREAM_URL}?after=${encodeURIComponent(String(afterSeq))}${scope ? "&workspace=" + encodeURIComponent(scope) : ""}`;
    let es: EventSourceLike;
    try {
      es = deps.createEventSource(url);
    } catch {
      onTransportLost();
      return;
    }
    source = es;

    es.onopen = () => {
      if (myGen !== generation) return;
      markOpen();
    };
    es.onmessage = (ev) => {
      if (myGen !== generation) return;
      handleEnvelope(ev.data);
    };
    es.onerror = () => {
      if (myGen !== generation) return;
      onTransportLost();
    };
    // Named control frames (heartbeat carries no event id, reset closes the stream).
    es.addEventListener("heartbeat", () => {
      if (myGen !== generation) return;
      recordActivity(deps.now());
      confirmHealthy();
    });
    es.addEventListener("fault", (ev) => {
      if (myGen !== generation) return;
      try {
        const fault = JSON.parse(ev.data) as { code?: unknown };
        if (fault.code !== "runtime-host-unavailable") return;
      } catch {
        return;
      }
      onTransportLost();
    });
    es.addEventListener("reset", () => {
      if (myGen !== generation) return;
      // Cursor older than retention: reload the snapshot, keep it visible.
      void join(true);
    });
  }

  function handleEnvelope(data: string): void {
    let env: RuntimeEnvelope;
    try {
      env = JSON.parse(data) as RuntimeEnvelope;
    } catch {
      return;
    }
    const at = deps.now();
    const result = applyEvent(state.store, env);
    if (result.outcome === "applied") {
      setState({ store: result.store, lastEventAt: at }, result.writes);
      confirmHealthy();
      if (result.filesBumped) {
        for (const listener of filesListeners) listener(result.store.filesRevision);
      }
    } else {
      recordActivity(at);
      if (result.outcome === "duplicate") confirmHealthy();
      else void join(true);
    }
  }

  /**
   * The tab has stayed hidden: stop every transport and timer. Nothing is
   * installed or discarded — the store keeps the cursor it reached, and the
   * connection says `reconnecting` because it is no longer current.
   */
  function suspend(): void {
    suspendTimer = null;
    if (suspended || !state.enabled) return;
    suspended = true;
    closeSource();
    clearFallback();
    reconnectTimer = clearTimer(reconnectTimer);
    for (const read of snapshotReads) read.abort();
    snapshotReads.clear();
    setState({ connection: "reconnecting" });
  }

  /**
   * Visible again: resume the stream from the cursor the store reached. The
   * journal replays every event since, or answers `reset` when the cursor fell
   * out of retention, which rejoins through a full snapshot. The connection
   * stays `reconnecting` until the stream is open, so nothing looks current
   * before it is.
   */
  function wake(): void {
    if (!suspended) return;
    suspended = false;
    firstFailureAt = null;
    reconnectAttempts = 0;
    if (hasSnapshot) openStream(state.store.cursor);
    else void join(false);
  }

  function onVisibilityChange(): void {
    const visibility = deps.visibility;
    if (!visibility || !state.enabled) return;
    if (visibility.hidden()) {
      if (!suspended && suspendTimer === null) suspendTimer = deps.setTimeout(suspend, HIDDEN_SUSPEND_MS);
      return;
    }
    suspendTimer = clearTimer(suspendTimer);
    wake();
  }

  /** Any transport failure funnels here: escalate reconnecting → degraded → offline. */
  function onTransportLost(): void {
    if (suspended) return;
    closeSource();
    const now = deps.now();
    if (firstFailureAt === null) firstFailureAt = now;
    const downFor = now - firstFailureAt;

    if (downFor >= DEGRADE_AFTER_MS) {
      startFallback();
      return;
    }
    setState({ connection: "reconnecting" });
    scheduleReconnect();
  }

  function scheduleReconnect(): void {
    reconnectTimer = clearTimer(reconnectTimer);
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
    reconnectAttempts += 1;
    reconnectTimer = deps.setTimeout(() => {
      reconnectTimer = null;
      resume();
    }, delay);
  }

  /** Reconcile the complete projection before resuming SSE. A snapshot can
   * repair a missing session even when the journal cursor has not advanced. */
  function resume(): void {
    if (!hasSnapshot) {
      void join(false);
      return;
    }
    void refreshSnapshotAndResume();
  }

  async function refreshSnapshotAndResume(): Promise<void> {
    const myGen = generation;
    const before = state.store;
    try {
      const snapshot = await fetchSnapshot();
      if (myGen !== generation) return;
      // Manual refresh can install a newer projection while this read waits.
      // Preserve it on equal cursors, as well as preserving newer live events.
      if (snapshot.snapshotSeq > state.store.cursor
        || (snapshot.snapshotSeq === state.store.cursor && state.store === before)) {
        const previousFiles = state.store.filesRevision;
        setState({
          store: installSnapshot(snapshot, state.store),
          lastEventAt: deps.now(),
          structuredHostsEnabled: snapshot.structuredHostsEnabled === true,
        });
        if (snapshot.filesRevision > previousFiles) {
          for (const listener of filesListeners) listener(snapshot.filesRevision);
        }
      }
      openStream(state.store.cursor);
    } catch (error) {
      if (myGen !== generation) return;
      if (state.store !== before) return openStream(state.store.cursor);
      if (error instanceof RuntimePlaneAbsentError) return markPlaneAbsent();
      onTransportLost();
    }
  }

  /** Bounded poll fallback: refresh the snapshot every 10s and periodically retry SSE. */
  function startFallback(): void {
    closeSource();
    clearFallback();
    const myEpoch = fallbackEpoch;
    setState({ connection: "degraded" });
    void pollFallback(myEpoch);
    fallbackTimer = deps.setInterval(() => void pollFallback(myEpoch), FALLBACK_POLL_MS);
    sseRetryTimer = deps.setTimeout(() => {
      sseRetryTimer = null;
      clearFallback();
      firstFailureAt = null;
      reconnectAttempts = 0;
      resume();
    }, SSE_RETRY_MS);
  }

  async function pollFallback(myEpoch: number): Promise<void> {
    const myPollSerial = ++fallbackPollSerial;
    try {
      const snapshot = await fetchSnapshot();
      if (
        myEpoch !== fallbackEpoch
        || snapshot.snapshotSeq < state.store.cursor
        || (snapshot.snapshotSeq === state.store.cursor && myPollSerial < fallbackAppliedSerial)
      ) return;
      fallbackAppliedSerial = Math.max(fallbackAppliedSerial, myPollSerial);
      const prevFiles = state.store.filesRevision;
      setState({
        store: installSnapshot(snapshot, state.store),
        lastEventAt: deps.now(),
        connection: "degraded",
        structuredHostsEnabled: snapshot.structuredHostsEnabled === true,
      });
      if (snapshot.filesRevision > prevFiles) {
        for (const listener of filesListeners) listener(snapshot.filesRevision);
      }
    } catch (error) {
      if (error instanceof RuntimePlaneAbsentError) return markPlaneAbsent();
      if (myEpoch !== fallbackEpoch) return;
      // Still down. If nothing has been served for long enough, go offline.
      const last = state.lastEventAt;
      if (last !== null && deps.now() - last >= OFFLINE_AFTER_MS && state.connection !== "offline") {
        setState({ connection: "offline" });
      }
    }
  }

  return {
    getState: () => state,
    subscribe(listener, interest) {
      const registered = { listener };
      const keys = interest?.keys;
      if (!keys) {
        const target = interest?.activity ? activityListeners : listeners;
        target.add(registered);
        return () => { target.delete(registered); };
      }
      const names: string[] = [];
      if (keys.conversation) names.push("conversation:" + keys.conversation);
      if (keys.artifact) names.push("artifact:" + keys.artifact);
      if (keys.operation) names.push("operation:" + keys.operation);
      if (keys.flow) names.push("flow:" + keys.flow);
      if (keys.deployments) names.push("deployments");
      if (keys.deliveries) {
        deliverySubscribers++;
        activeDeliveryConversations(state.store);
        for (const id of keys.deliveries) names.push("delivery:" + id);
      }
      keyed.add(registered);
      if (interest?.activity) activityListeners.add(registered);
      for (const name of names) {
        const bucket = byKey.get(name) ?? new Set<Subscription>();
        bucket.add(registered);
        byKey.set(name, bucket);
      }
      return () => {
        if (!keyed.delete(registered)) return;
        if (keys.deliveries) deliverySubscribers--;
        activityListeners.delete(registered);
        for (const name of names) {
          const bucket = byKey.get(name);
          bucket?.delete(registered);
          if (!bucket?.size) byKey.delete(name);
        }
      };
    },
    subscribeFilesRevision(listener) {
      filesListeners.add(listener);
      return () => filesListeners.delete(listener);
    },
    start() {
      // A plane-absent deployment stays inert for the tab: every remounting
      // consumer calls start(), and re-joining would only re-learn the same
      // 503 while flipping authority back on in between.
      if (planeAbsent || state.enabled) return;
      setState({ enabled: true, connection: "reconnecting" });
      unsubscribeVisibility = deps.visibility?.subscribe(onVisibilityChange) ?? null;
      /* A tab that starts hidden still joins once; it suspends after the
         same grace period as one that was hidden later. */
      if (deps.visibility?.hidden()) suspendTimer = deps.setTimeout(suspend, HIDDEN_SUSPEND_MS);
      void join(false);
    },
    stop() {
      goInert();
    },
    async refresh() {
      const myGen = generation;
      try {
        const snapshot = await fetchSnapshot();
        // A newer generation already superseded us (reconnect/stop raced): the
        // fetch itself succeeded and fresher state is live, so report success.
        if (myGen !== generation) return true;
        // Monotonic install (same guard as pollFallback): a slow refresh
        // response that lost the race to live events or a newer snapshot must
        // never regress the cursor. The refresh itself succeeded — fresher
        // state than the response is already live — so still report success.
        if (snapshot.snapshotSeq < state.store.cursor) return true;
        const previousFiles = state.store.filesRevision;
        hasSnapshot = true;
        // Refresh the structured-hosts rollback gate alongside the store — every
        // other snapshot-install path (join/resume/fallback) does, so a manual
        // dead-host Re-check must too, or a tab keeps a stale gate after a
        // rollback flip (issue #241 finding 1).
        setState({
          store: installSnapshot(snapshot, state.store),
          lastEventAt: deps.now(),
          structuredHostsEnabled: snapshot.structuredHostsEnabled === true,
        });
        if (snapshot.filesRevision > previousFiles) {
          for (const listener of filesListeners) listener(snapshot.filesRevision);
        }
        return true;
      } catch (error) {
        if (error instanceof RuntimePlaneAbsentError) markPlaneAbsent();
        return false;
      }
    },
  };
}

/* ------------------------------------------------------------------ *
 * Landing-disabled flag + default singleton                          *
 * ------------------------------------------------------------------ */

/**
 * The runtime UI ships on: structured hosting is the default transport, and
 * its controls are what operators drive it with. `NEXT_PUBLIC_RUNTIME_UI=0` is
 * the build-time rollback (read through the same normalisation as the
 * server-side switches, so a quoted or padded value still rolls back); a
 * `llv_runtime_ui=1` localStorage override still turns the surface back on for
 * local UX evidence on an isolated dev port.
 *
 * Turning the surface on is not a claim that a runtime host exists — this value
 * is inlined at build time and cannot know. The bus resolves that at runtime and
 * goes inert on a plane-absent deployment (see `markPlaneAbsent`).
 */
let runtimeUiTestOverride: boolean | null = null;

export function isRuntimeUiEnabled(): boolean {
  if (runtimeUiTestOverride !== null) return runtimeUiTestOverride;
  // The literal member expression is what Next inlines at build time; keep it.
  if (!rolledBack(process.env.NEXT_PUBLIC_RUNTIME_UI)) return true;
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem("llv_runtime_ui") === "1";
  } catch {
    return false;
  }
}

let singleton: RuntimeBus | null = null;

function browserDeps(): RuntimeBusDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    visibility: typeof document === "undefined" ? undefined : {
      hidden: hiddenTrafficSuspended,
      subscribe: (listener) => {
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
      },
    },
    createEventSource: (url) => openEventStream(url) as unknown as EventSourceLike,
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  };
}

/** The tab-wide runtime bus. Lazily created; inert until start() runs. */
export function getRuntimeBus(): RuntimeBus {
  if (!singleton) singleton = createRuntimeBus(browserDeps());
  return singleton;
}

/** Stop every timer/transport owned by the browser singleton and forget it. */
export function resetRuntimeBusForTests(): void {
  singleton?.stop();
  singleton = null;
}

/** Lifecycle-scoped switch for DOM tests that intentionally exercise legacy UI. */
export function setRuntimeUiEnabledForTests(enabled: boolean | null): void {
  resetRuntimeBusForTests();
  runtimeUiTestOverride = enabled;
}

/** Install one lifecycle-owned bus so component tests exercise the real hooks. */
export function setRuntimeBusForTests(bus: RuntimeBus | null): void {
  resetRuntimeBusForTests();
  singleton = bus;
  runtimeUiTestOverride = bus === null ? null : true;
}
