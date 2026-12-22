"use client";

import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLocale } from "@/lib/i18n";
import { isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";

import { EngineMark } from "../EngineMark";
import type { LimitsSnapshot } from "../limitsSnapshot";
import { AntigravityBody, antigravityCardState, antigravityStateLine, antigravityStateTone, useAntigravityAccount } from "../onboarding/AntigravityAccount";
import { formatQuotaAsOf } from "../rateLimit";
import { AccountLine, limitWords } from "./AccountLine";
import { LinePanel } from "./CopilotLines";
import { useOutsidePress } from "./useFlyout";

/** A reading older than this names its hour. */
const OLD_SECONDS = 300;

/**
 * Antigravity's one account. The engine reports no weekly amount: the line
 * says how its sign-in stands, and its popover names the 5-hour window while
 * one is used up.
 */
export function AntigravityLine({ limits: snapshot, host }: { limits: LimitsSnapshot; host: HTMLElement | null }) {
  const { t, locale } = useLocale();
  const { now } = snapshot;
  const agy = useAntigravityAccount();
  const [open, setOpen] = useState(false);
  const line = useRef<HTMLDivElement>(null);
  useOutsidePress(open, "[data-engine-panel=\"antigravity\"], [data-engine-limits=\"antigravity\"]", () => setOpen(false));
  const session = snapshot.data?.antigravity?.session ?? null;
  const spent = session !== null && Boolean(snapshot.data?.antigravityAccountId) && isAntigravitySessionWindowActive(session, now) ? session : null;
  if (!spent && agy.cli === null) return null;
  const state = antigravityCardState(agy);
  const words = antigravityStateLine(t, state, agy.plan, "row") ?? "…";
  const old = spent?.observedAt != null && now - spent.observedAt > OLD_SECONDS ? formatQuotaAsOf(spent.observedAt, locale, now * 1000) : null;
  return (
    <div ref={line} data-engine-limits="antigravity">
      <AccountLine
        account="antigravity"
        name="Antigravity"
        mark={<EngineMark engine="antigravity" size={12} label="Antigravity" />}
        words={spent ? limitWords(t, spent, null, now, old) : words}
        left={null}
        note={spent ? t("nav.percent", { n: Math.max(0, Math.round(100 - spent.usedPercent)) }) : words}
        noteTone={spent ? "text-warning" : state === "connected" ? "text-muted" : antigravityStateTone(state)}
        open={open}
        openLabel={t("nav.openAccounts", { engine: "Antigravity", account: words })}
        onOpen={() => {
          setOpen((value) => !value);
          if (!open) void agy.reload();
        }}
      />
      {open && host ? createPortal(
        <LinePanel title="Antigravity" marker="antigravity" onClose={() => {
          setOpen(false);
          requestAnimationFrame(() => line.current?.querySelector<HTMLElement>("[data-account-open]")?.focus());
        }}>
          <AntigravityBody agy={agy} />
        </LinePanel>,
        host,
      ) : null}
    </div>
  );
}
