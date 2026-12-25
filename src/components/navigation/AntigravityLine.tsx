"use client";

import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLocale } from "@/lib/i18n";
import { isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";

import { EngineMark } from "../EngineMark";
import type { LimitsSnapshot } from "../limitsSnapshot";
import { AntigravityBody, antigravityCardState, antigravityStateLine, antigravityStateTone, useAntigravityAccount } from "../onboarding/AntigravityAccount";
import { engineTintOf } from "../utils";
import { LeftValue, LINE_ROW, WHOLE_LINE } from "./AccountLine";
import { LinePanel, quotaDetail } from "./CopilotLine";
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
  const status = useRef<HTMLDivElement>(null);
  useOutsidePress(open, "[data-engine-panel=\"antigravity\"], [data-engine-limits=\"antigravity\"]", () => setOpen(false));
  const session = snapshot.data?.antigravity?.session ?? null;
  const spent = session !== null && Boolean(snapshot.data?.antigravityAccountId) && isAntigravitySessionWindowActive(session, now) ? session : null;
  /* The server has not answered about `agy` yet. */
  if (!spent && agy.cli === null) return null;
  const state = antigravityCardState(agy);
  const words = antigravityStateLine(t, state, agy.plan, "row") ?? "…";
  const quota = quotaDetail(t, locale, "antigravity", spent, now);
  const summary = ["Antigravity", quota ? snapshot.data?.antigravity?.plan ?? agy.plan : null, quota?.text ?? words].filter(Boolean).join(" · ");
  const row = { "data-system-line": "", "data-snap": "", "data-counted": "", "data-account-line-of": "antigravity", title: summary };
  const contents = (
    <>
      <span className="flex min-w-max flex-1 items-center gap-1.5">
        <span data-meter-name="" className="text-[11.5px] font-semibold text-primary">Antigravity</span>
        <EngineMark engine="antigravity" size={12} label="Antigravity" />
      </span>
      {!quota
        ? <span data-account-note="" data-antigravity-state={state} className={`min-w-0 shrink truncate text-[10px] ${state === "connected" ? "text-muted" : antigravityStateTone(state)}`}>{words}</span>
        : <LeftValue word={t("limits.left")} left={quota.left} engineColor={engineTintOf("antigravity").color} />}
    </>
  );
  return (
    <div data-engine-limits="antigravity">
      {/* Keep the sign-in result in the open panel until dismissal. */}
      {!open && !quota && state === "connected" ? (
        <div {...row} ref={status} tabIndex={-1} className={LINE_ROW}>{contents}</div>
      ) : (
        <button {...row} ref={trigger} type="button" data-account-open="antigravity" aria-haspopup="dialog" aria-expanded={open} className={WHOLE_LINE} onClick={() => {
          setOpen((value) => !value);
          if (!open) void agy.reload();
        }}>{contents}</button>
      )}
      {open && host ? createPortal(
        <LinePanel title="Antigravity" marker="antigravity" onClose={() => {
          setOpen(false);
          requestAnimationFrame(() => (trigger.current ?? status.current)?.focus());
        }}>
          {quota && <p className="text-secondary tabular-nums">{quota.text}</p>}
          <AntigravityBody agy={agy} />
        </LinePanel>,
        host,
      ) : null}
    </div>
  );
}
