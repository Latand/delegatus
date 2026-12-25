"use client";

import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLocale } from "@/lib/i18n";
import { isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";

import { EngineMark } from "../EngineMark";
import type { LimitsSnapshot } from "../limitsSnapshot";
import { AntigravityBody, antigravityCardState, antigravityStateLine, antigravityStateTone, useAntigravityAccount } from "../onboarding/AntigravityAccount";
import { formatQuotaAsOf, windowLabel } from "../rateLimit";
import { engineTintOf } from "../utils";
import { LeftValue, WHOLE_LINE } from "./AccountLine";
import { LinePanel, OLD_SECONDS } from "./CopilotLine";
import { useOutsidePress } from "./useFlyout";

/**
 * Antigravity's one account. The engine reports no weekly amount: the line
 * says how its sign-in stands, or what is left of the 5-hour window while one
 * is used up.
 */
export function AntigravityLine({ limits: snapshot, host }: { limits: LimitsSnapshot; host: HTMLElement | null }) {
  const { t, locale } = useLocale();
  const { now } = snapshot;
  const agy = useAntigravityAccount();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useOutsidePress(open, "[data-engine-panel=\"antigravity\"], [data-engine-limits=\"antigravity\"]", () => setOpen(false));
  const session = snapshot.data?.antigravity?.session ?? null;
  const spent = session !== null && Boolean(snapshot.data?.antigravityAccountId) && isAntigravitySessionWindowActive(session, now) ? session : null;
  /* The server has not answered about `agy` yet. */
  if (!spent && agy.cli === null) return null;
  const state = antigravityCardState(agy);
  const words = antigravityStateLine(t, state, agy.plan, "row") ?? "…";
  const left = spent ? Math.max(0, Math.min(100, 100 - spent.usedPercent)) : null;
  const old = spent?.observedAt != null && now - spent.observedAt > OLD_SECONDS ? formatQuotaAsOf(spent.observedAt, locale, now * 1000) : null;
  const summary = ["Antigravity", snapshot.data?.antigravity?.plan ?? agy.plan, spent && left !== null ? `${windowLabel(t, "session", spent.windowMinutes)} ${t("limits.left")} ${Math.round(left)}%` : words, old].filter(Boolean).join(" · ");
  return (
    <div data-engine-limits="antigravity">
      <button ref={trigger} type="button" data-system-line="" data-snap="" data-counted="" data-account-line-of="antigravity" data-account-open="antigravity" aria-haspopup="dialog" aria-expanded={open} title={summary} className={WHOLE_LINE} onClick={() => {
        setOpen((value) => !value);
        if (!open) void agy.reload();
      }}>
        <span className="flex min-w-max flex-1 items-center gap-1.5">
          <span data-meter-name="" className="text-[11.5px] font-semibold text-primary">Antigravity</span>
          <EngineMark engine="antigravity" size={12} label="Antigravity" />
        </span>
        {left === null
          ? <span data-account-note="" data-antigravity-state={state} className={`min-w-0 shrink truncate text-[10px] ${state === "connected" ? "text-muted" : antigravityStateTone(state)}`}>{words}</span>
          : <LeftValue word={t("limits.left")} left={left} engineColor={engineTintOf("antigravity").color} />}
      </button>
      {open && host ? createPortal(
        <LinePanel title="Antigravity" marker="antigravity" onClose={() => {
          setOpen(false);
          requestAnimationFrame(() => trigger.current?.focus());
        }}>
          <AntigravityBody agy={agy} />
        </LinePanel>,
        host,
      ) : null}
    </div>
  );
}
