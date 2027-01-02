"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { LegatusScreenRead } from "@/lib/orchestrator/legatusScreen";

/** How often the open Legatus screen reads its seat and the orchestrators. */
export const LEGATUS_POLL_MS = 10_000;
/** How often the sidebar's Legatus row reads them while the screen is closed. */
export const LEGATUS_IDLE_POLL_MS = 30_000;

export interface LegatusScreenState {
  read: LegatusScreenRead | null;
  failed: boolean;
  refresh: () => Promise<void>;
}

/**
 * The Legatus screen's one read (`GET /api/legatus`): on mount, then every
 * ten seconds while the screen is drawn. A failed read keeps the last answer
 * and says so; an answer from before a newer request is dropped.
 */
export function useLegatusScreen(active: boolean, initial?: LegatusScreenRead, intervalMs = LEGATUS_POLL_MS): LegatusScreenState {
  const [state, setState] = useState<{ read: LegatusScreenRead | null; failed: boolean }>(() => ({ read: initial ?? null, failed: false }));
  const sequence = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const seq = ++sequence.current;
    try {
      const response = await fetch("/api/legatus", { signal, cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const read = await response.json() as LegatusScreenRead;
      if (seq === sequence.current && !signal?.aborted) setState({ read, failed: false });
    } catch {
      if (seq === sequence.current && !signal?.aborted) setState((held) => ({ read: held.read, failed: true }));
    }
  }, []);
  useEffect(() => {
    if (!active || initial) return;
    const controller = new AbortController();
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the read sets state when its answer arrives */
    void refresh(controller.signal);
    const timer = setInterval(() => { void refresh(controller.signal); }, intervalMs);
    return () => { controller.abort(); clearInterval(timer); };
  }, [active, initial, refresh, intervalMs]);
  return useMemo(() => ({ ...state, refresh: () => refresh() }), [state, refresh]);
}

/** «Start Legatus»: one idempotent request, retried with the same key. */
const causes = ["cli-missing", "too-old", "unreadable-features", "config", "timeout", "signed-out", "unavailable"] as const;
type Cause = typeof causes[number];

export async function startLegatus(clientRequestId: string, engine?: "claude"): Promise<
  { ok: true; fallback: boolean } | { ok: false; status: number; cause?: Cause; claude?: "cli-missing" | "signed-out"; offerClaude?: boolean }
> {
  try {
    const response = await fetch("/api/legatus", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientRequestId, engine }),
    });
    const body = await response.json().catch(() => null);
    if (response.ok) return { ok: true, fallback: body?.fallback === "claude" };
    const claude = body?.code === "ENGINE_NOT_CONNECTED" && body.details?.engine === "claude" ? body.details.reason : null;
    return { ok: false, status: response.status, claude: claude === "cli-missing" || claude === "signed-out" ? claude : undefined,
      cause: causes.find(value => value === body?.codexFailure),
      offerClaude: body?.offerClaude === true };
  } catch {
    return { ok: false, status: 0 };
  }
}
