"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { type Locale, translate } from "@/lib/i18n";
import { LIMITS_RATE_LIMITED_REASON, LIMITS_REAUTH_REQUIRED_REASON, type EngineLimits, type LimitsPayload, type LimitsProvenance } from "@/lib/types";

import { formatQuotaAsOf, localeBcp47 as bcp47 } from "./rateLimit";

/** What `/api/limits` last answered, kept across a failed read, and the reasons a reading is old. The sidebar's system block draws it. */

const POLL_MS = 60_000;

/** Human "as of HH:MM" hint for a stale snapshot. The Codex block renders this
    text alongside the dimming, giving that state a readable reason. */
export function fmtStaleSince(staleSince: string | null | undefined, locale: Locale): string | null {
  return formatQuotaAsOf(staleSince, locale);
}

export function fmtQuotaStaleHint(stale: boolean, observedAt: number | null, locale: Locale): string | null {
  if (!stale) return null;
  return formatQuotaAsOf(observedAt, locale) ?? translate(locale, "accounts.limitsStale");
}

export function fmtLimitsFailureReason(meta: LimitsProvenance, locale: Locale): string | null {
  if (meta.source !== "unavailable" && meta.source !== "cache") return null;
  if (meta.reason === LIMITS_REAUTH_REQUIRED_REASON) return translate(locale, "limits.reauthRequired");
  if (meta.reason !== LIMITS_RATE_LIMITED_REASON || !meta.retryAt) return null;
  const retryAt = new Date(meta.retryAt);
  if (Number.isNaN(retryAt.getTime())) return translate(locale, "limits.rateLimited");
  return translate(locale, "limits.rateLimitedRetry", {
    time: retryAt.toLocaleTimeString(bcp47(locale), { hour: "2-digit", minute: "2-digit", hour12: false }),
  });
}

/** True only when both payloads name a Codex account and the id changed. A
    freshly added account has no transcripts, so its payload arrives with
    `codex: null`; without this guard the sticky merge would carry the previous
    account's percentages forward under the new account's name. */
function accountChanged(previous: LimitsPayload | null, next: LimitsPayload, engine: "claude" | "codex" | "copilot" | "antigravity"): boolean {
  if (!previous) return false;
  const prevId = engine === "claude"
    ? previous.claudeAccountId ?? null
    : engine === "codex"
      ? previous.codexAccountId ?? null
      : engine === "copilot"
        ? previous.copilotAccountId ?? null
        : previous.antigravityAccountId ?? null;
  const nextId = engine === "claude"
    ? next.claudeAccountId ?? null
    : engine === "codex"
      ? next.codexAccountId ?? null
      : engine === "copilot"
        ? next.copilotAccountId ?? null
        : next.antigravityAccountId ?? null;
  if (prevId === null || nextId === null) return false;
  return prevId !== nextId;
}

function antigravityLimitExpired(limits: EngineLimits | null | undefined): boolean {
  const session = limits?.session;
  if (!session) return true;
  const nowSec = Math.floor(Date.now() / 1000);
  if (session.resetsAt !== null) return session.resetsAt <= nowSec;
  if (session.observedAt != null) return nowSec >= session.observedAt + (session.windowMinutes ?? 300) * 60;
  return false;
}

export function stickyPayload(previous: LimitsPayload | null, next: LimitsPayload): LimitsPayload {
  const claudeChanged = accountChanged(previous, next, "claude");
  const codexChanged = accountChanged(previous, next, "codex");
  const copilotChanged = accountChanged(previous, next, "copilot");
  const antigravityChanged = accountChanged(previous, next, "antigravity");
  const antigravityCleared = next.antigravity === null && next.provenance.antigravity?.source === "unavailable";
  const previousAntigravity = antigravityLimitExpired(previous?.antigravity) ? null : (previous?.antigravity ?? null);
  return {
    claude: claudeChanged ? next.claude : (next.claude ?? previous?.claude ?? null),
    // A switch clears the prior account's values. Same-account refreshes may
    // retain the last snapshot while provenance explains its freshness.
    codex: codexChanged ? next.codex : (next.codex ?? previous?.codex ?? null),
    copilot: copilotChanged ? next.copilot : (next.copilot ?? previous?.copilot ?? null),
    antigravity: antigravityChanged || antigravityCleared ? (next.antigravity ?? null) : (next.antigravity ?? previousAntigravity),
    claudeAccountId: next.claudeAccountId ?? previous?.claudeAccountId ?? null,
    codexAccountId: next.codexAccountId ?? previous?.codexAccountId ?? null,
    copilotAccountId: next.copilotAccountId ?? previous?.copilotAccountId ?? null,
    antigravityAccountId: next.antigravityAccountId ?? previous?.antigravityAccountId ?? null,
    provenance: next.provenance,
    staleSince: next.staleSince ?? null,
  };
}

/** Masks Codex values until the payload explicitly names the active account.
    A stale request can still complete, while its quota values stay detached from
    the visible account until a payload with the same identity arrives. */
export function codexLimitsForActiveAccount(payload: Pick<LimitsPayload, "codex" | "codexAccountId"> | null, activeAccountId: string): EngineLimits | null {
  if (!payload?.codex || !activeAccountId || payload.codexAccountId !== activeAccountId) return null;
  return payload.codex;
}

/** Engine-symmetric masking gate: the same account-ownership stamp check for
    either engine, so a stale limits response never renders one account's
    percentages under another account's label (Fable/Sol invariant 19). */
export function limitsForActiveAccount(limits: EngineLimits | null, payloadAccountId: string | null, activeAccountId: string): EngineLimits | null {
  if (!limits || !activeAccountId || payloadAccountId !== activeAccountId) return null;
  return limits;
}

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A single latest-request-wins limits channel. Abort improves resource use;
    the generation check also protects callers whose fetch implementation still
    resolves an aborted response. */
export function createLatestLimitsLoader(fetcher: Fetcher, onPayload: (payload: LimitsPayload) => void) {
  let generation = 0;
  let controller: AbortController | null = null;
  return {
    async load(): Promise<boolean> {
      controller?.abort();
      const requestGeneration = ++generation;
      controller = new AbortController();
      try {
        const response = await fetcher("/api/limits", { signal: controller.signal });
        if (!response.ok) return false;
        const payload = await response.json() as LimitsPayload;
        if (requestGeneration !== generation) return false;
        controller = null;
        onPayload(payload);
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      generation += 1;
      controller?.abort();
      controller = null;
    },
  };
}

export interface LimitsSnapshot {
  data: LimitsPayload | null;
  /** Unix seconds: when `data` arrived, and the clock every window is read against. */
  at: number;
  now: number;
  /** Reads again now: a switch of account dropped the server's cached answer. */
  reload: () => void;
}

/** The last answer, kept past the block that drew it, so a block that opens again shows it while it reads anew. */
let lastSnap: { data: LimitsPayload; at: number } | null = null;

export function resetLimitsSnapshotForTests(): void {
  lastSnap = null;
}

/** One poll of every engine's limits, once a minute while something draws them. */
export function useLimitsSnapshot(): LimitsSnapshot {
  const [snap, setSnap] = useState(() => lastSnap);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const reload = useCallback(() => void loadRef.current(), []);
  useEffect(() => {
    let active = true;
    const loader = createLatestLimitsLoader(fetch, (json) => {
      lastSnap = { data: stickyPayload(lastSnap?.data ?? null, json), at: Date.now() / 1000 };
      setSnap(lastSnap);
    });
    const load = async () => {
      await loader.load();
      if (active) setNow(Date.now() / 1000);
    };
    loadRef.current = load;
    void load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
      loader.dispose();
      loadRef.current = async () => {};
    };
  }, []);
  return { data: snap?.data ?? null, at: snap?.at ?? now, now, reload };
}
