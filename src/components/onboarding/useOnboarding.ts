"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { onOpenKeys } from "@/components/keys/openKeys";
import { hostPlatformOf, type HostPlatform } from "@/lib/onboarding/agentInstallCommands";
import type { OnboardingMarker, OnboardingPatch, OnboardingStepId } from "@/lib/onboarding/marker";

/**
 * Where the setup guide opens from (#1876, design §6): by itself on a first
 * run, from the three menu rows, from the zero-projects panel, and on a
 * given step from the QR popover and the mic menu. Every entry dispatches one
 * window event; the dialog is mounted once, in the Viewer.
 */

/** `mapping` and `voice` open the Agents table or the Voice step alone, for the menu rows. */
export type OnboardingMode = "guide" | "mapping" | "voice";

type OpenRequest = { mode: OnboardingMode; step: OnboardingStepId | null };

const OPEN_EVENT = "llv:open-onboarding";

/** Whether `GET /api/onboarding` has answered: `pending` until it does,
    `failed` when it refused or never arrived, `read` once its marker (which
    may be null, an install never decided) is known. */
export type OnboardingMarkerStatus = "pending" | "failed" | "read";

/** A first run still in progress, which is all the guide's newcomer help
    (the cost estimate, the cheaper choice) is shown to: a read marker that is
    never decided, or neither completed nor dismissed. An existing install, a
    guide finished or left once and opened again from the menu, and a marker
    not read yet or not readable, read as before. */
export function unfinishedFirstRun(marker: OnboardingMarker | null, status: OnboardingMarkerStatus): boolean {
  if (status !== "read") return false;
  return marker === null || (marker.reason !== "existing-install" && !marker.completedAt && !marker.dismissedAt);
}

export function openOnboarding(mode: OnboardingMode = "guide", step: OnboardingStepId | null = null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenRequest>(OPEN_EVENT, { detail: { mode, step } }));
}

/* What the interface walk (#2166 §3.8) reads of the guide: whether the marker
   has been read, what it says, and whether the guide's dialog is open. The
   guide's host owns the read; the walk only follows it. */
export type OnboardingSnapshot = { loaded: boolean; marker: OnboardingMarker | null; guideOpen: boolean };

let snapshot: OnboardingSnapshot = { loaded: false, marker: null, guideOpen: false };
const snapshotListeners = new Set<() => void>();

export function publishOnboarding(next: Partial<OnboardingSnapshot>): void {
  const merged = { ...snapshot, ...next };
  if (merged.loaded === snapshot.loaded && merged.marker === snapshot.marker && merged.guideOpen === snapshot.guideOpen) return;
  snapshot = merged;
  for (const listener of snapshotListeners) listener();
}

const subscribeSnapshot = (listener: () => void) => {
  snapshotListeners.add(listener);
  return () => { snapshotListeners.delete(listener); };
};

const SERVER_SNAPSHOT: OnboardingSnapshot = { loaded: false, marker: null, guideOpen: false };

export function useOnboardingSnapshot(): OnboardingSnapshot {
  return useSyncExternalStore(subscribeSnapshot, () => snapshot, () => SERVER_SNAPSHOT);
}

export function resetOnboardingSnapshotForTests(): void {
  snapshot = SERVER_SNAPSHOT;
}

export async function putOnboarding(patch: OnboardingPatch): Promise<OnboardingMarker | null> {
  try {
    const response = await fetch("/api/onboarding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!response.ok) return null;
    return ((await response.json()) as { marker?: OnboardingMarker }).marker ?? null;
  } catch {
    return null;
  }
}

/** A page that opened on something specific (a conversation hash, a
    pipeline route, a `?k=` landing) is left alone even on a first run. */
export function landingAllowsGuide(location: Pick<Location, "hash" | "search" | "pathname">): boolean {
  if (location.hash && location.hash !== "#") return false;
  if (new URLSearchParams(location.search).has("k")) return false;
  return !location.pathname.startsWith("/pipelines");
}

/** Why the guide is open: the person asked for it, a first run opened it, or
    only the inherited-state notice is owed on an install the guide had already
    settled (completed, left, or marked an existing install). */
type OpenOrigin = "user" | "first-run" | "notice";

export function useOnboarding(): {
  mode: OnboardingMode | null;
  step: OnboardingStepId | null;
  /** Counts openings, so every open starts the dialog afresh. */
  opening: number;
  marker: OnboardingMarker | null;
  markerStatus: OnboardingMarkerStatus;
  /** The seat tick's check interval, which the orchestrator step names. */
  checkMinutes: number | null;
  legacyState: boolean;
  /** A first run opened the guide by itself, which is when its welcome is shown. */
  selfOpened: boolean;
  /** The system Delegatus runs on, as the marker read named it. */
  hostPlatform: HostPlatform;
  hostWsl: boolean;
  close: (outcome: "dismissed" | "completed", steps?: OnboardingPatch["steps"], noticeShown?: boolean) => void;
} {
  const [mode, setMode] = useState<OnboardingMode | null>(null);
  const [step, setStep] = useState<OnboardingStepId | null>(null);
  const [opening, setOpening] = useState(0);
  const [marker, setMarker] = useState<OnboardingMarker | null>(null);
  const [markerStatus, setMarkerStatus] = useState<OnboardingMarkerStatus>("pending");
  const [legacyState, setLegacyState] = useState(false);
  const [origin, setOrigin] = useState<OpenOrigin>("user");
  /* Set by an open request, which can land before the first read answers. */
  const askedByUser = useRef(false);
  const [checkMinutes, setCheckMinutes] = useState<number | null>(null);
  const [hostPlatform, setHostPlatform] = useState<HostPlatform>("linux");
  const [hostWsl, setHostWsl] = useState(false);

  useEffect(() => publishOnboarding({ guideOpen: mode !== null }), [mode]);
  useEffect(() => { if (marker) publishOnboarding({ marker }); }, [marker]);

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenRequest | OnboardingMode | undefined>).detail;
      const request = typeof detail === "string" ? { mode: detail, step: null } : detail;
      askedByUser.current = true;
      setOrigin("user");
      setMode(request?.mode ?? "guide");
      setStep(request?.step ?? null);
      setOpening((value) => value + 1);
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    /* The voice step's «Open Keys» hands the screen to the menu's «Keys» page.
       The dialog steps aside without a verdict: an unfinished guide is still
       unfinished, and opens again as one. */
    const stopKeys = onOpenKeys(() => setMode(null));
    let cancelled = false;
    void fetch("/api/onboarding")
      .then(async (response) => response.ok ? (await response.json()) as { marker: OnboardingMarker | null; seatTickCheckMinutes?: unknown; legacyState?: boolean; hostPlatform?: unknown; hostWsl?: boolean } : null)
      .catch(() => null)
      .then((body) => {
        if (cancelled) return;
        /* A refusal, a lost request, or an answer without a marker field
           leaves the install undecided here: nothing is shown to a newcomer. */
        if (!body || body.marker === undefined || typeof body.marker !== "object") {
          setMarkerStatus("failed");
          return;
        }
        setMarkerStatus("read");
        setLegacyState(body.legacyState === true);
        setHostPlatform(hostPlatformOf(body.hostPlatform));
        setHostWsl(body.hostWsl === true);
        setMarker(body.marker);
        publishOnboarding({ loaded: true, marker: body.marker });
        if (typeof body.seatTickCheckMinutes === "number" && body.seatTickCheckMinutes > 0) setCheckMinutes(body.seatTickCheckMinutes);
        /* First run: never decided. A marker neither completed nor dismissed is
           a guide the page died in the middle of; both reopen by themselves. */
        const unfinished = body.marker === null || (!body.marker.completedAt && !body.marker.dismissedAt);
        /* The inherited-state notice is owed once whatever the guide's own
           state: an upgrade marker, a finished guide and a left one all hide
           the guide, and none of them told the person about the old data. */
        const noticeOwed = body.legacyState === true && !body.marker?.legacyNoticeAckedAt;
        if ((!unfinished && !noticeOwed) || !landingAllowsGuide(window.location)) return;
        if (!askedByUser.current) setOrigin(unfinished ? "first-run" : "notice");
        setMode((current) => current ?? "guide");
        /* Writing the marker now keeps a restart mid-guide from re-deciding
           this install as an upgrade. */
        if (body.marker === null) void putOnboarding({ steps: {} }).then((written) => { if (!cancelled && written) setMarker(written); });
      });
    return () => {
      cancelled = true;
      stopKeys();
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  const close = useCallback((outcome: "dismissed" | "completed", steps?: OnboardingPatch["steps"], noticeShown = false) => {
    setMode(null);
    /* Each step wrote its own state as it was left; completing adds only the
       fact of completion, and whatever the closing step itself decided. */
    /* A guide opened only for the notice leaves the settled marker as it was:
       closing it records the acknowledgement and nothing else. The dialog
       reports whether the notice was on screen during this opening: a guide
       opened on a step without it acknowledges nothing, and one that reached
       it by another route (the mapping table's connect link) does. */
    const acknowledge = legacyState && noticeShown ? { legacyNoticeAcknowledged: true as const } : {};
    const verdict = origin === "notice" && outcome === "dismissed" ? {} : outcome === "completed" ? { completed: true as const } : { dismissed: true as const };
    void putOnboarding({ ...verdict, ...acknowledge, ...(steps ? { steps } : {}) })
      .then((written) => { if (written) setMarker(written); });
  }, [legacyState, origin]);

  /* Opened by hand, the guide always carries the notice, where the clean-start
     steps live; opened by itself it carries it only until it was closed once. */
  const noticeShown = legacyState && (origin === "user" || !marker?.legacyNoticeAckedAt);

  return { mode, step, opening, marker, markerStatus, legacyState: noticeShown, selfOpened: origin === "first-run", hostPlatform, hostWsl, checkMinutes, close };
}
