"use client";

import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { accountPanelRequestWaiting, onAccountPanelRequest } from "@/lib/accounts/openPanel";
import { useLocale } from "@/lib/i18n";

import { useLimitsSnapshot } from "../limitsSnapshot";
import { AntigravityLine } from "./AntigravityLine";
import { CopilotLine } from "./CopilotLine";
import { EngineAccountLines } from "./EngineAccountLines";
import { SystemReadings } from "./SystemReadings";
import { SYSTEM_FOLDED_STORAGE_KEY, useStoredChoice } from "./storedChoice";
import { TelegramLine } from "./TelegramLine";
import { FitRows } from "./WholeRows";

/** The accounts' height: ten lines of 26 px, or the whole list when it is a line longer. */
const ACCOUNTS = 290;

/**
 * The foot of the sidebar: every account with what is left of its week, then
 * the machine's memory, processor and swap. Folded it is one row with no
 * number, no plan and no account name, because it is put away while somebody
 * else watches the screen; its polls stop with it, and what they last read is
 * on the screen again as soon as it opens. In a low window the accounts give
 * way, so that the block is never taller than the project list: the two share
 * a height from which the list's head takes 32 px.
 */
export function SystemBlock() {
  const { t } = useLocale();
  const [folded, toggle] = useStoredChoice(SYSTEM_FOLDED_STORAGE_KEY, "folded", "open");
  /* The accounts panel opens from the account lines inside, so a request for it
     unfolds the block, whose lines claim the request as they mount. A sidebar
     that was hidden mounts after the request and finds it waiting. */
  const unfold = useRef(toggle);
  useEffect(() => { unfold.current = folded ? toggle : () => {}; });
  useEffect(() => {
    if (accountPanelRequestWaiting()) unfold.current();
    return onAccountPanelRequest(() => unfold.current());
  }, []);
  return (
    <section aria-label={t("nav.system")} data-system={folded ? "folded" : "open"} className="relative flex max-h-[calc(48%-16px)] shrink-0 flex-col border-t border-border px-2 py-1">
      <button
        type="button"
        data-system-toggle=""
        aria-expanded={!folded}
        onClick={toggle}
        className="flex h-7 w-full shrink-0 items-center gap-2 rounded-control px-2 text-left text-ui font-medium text-secondary hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        <span className="flex-1">{t("nav.system")}</span>
        <ChevronDown className={`h-3.5 w-3.5 text-muted ${folded ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {folded ? null : <SystemLines />}
    </section>
  );
}

function SystemLines() {
  const limits = useLimitsSnapshot();
  /* The panels stand beside the sidebar, outside the scrolled list of lines. */
  const [host, setHost] = useState<HTMLElement | null>(null);
  return (
    <div data-system-lines="" className="flex min-h-0 flex-col pb-1">
      {/* What does not fit scrolls, and the line below, in the middle of what the whole lines leave, says how many. */}
      <FitRows of="account" room={() => ACCOUNTS} className="[&_[data-below]]:my-auto">
        <div>
          <EngineAccountLines engine="claude" label="Claude" limits={limits} host={host} />
          <EngineAccountLines engine="codex" label="Codex" limits={limits} host={host} />
          <CopilotLine limits={limits} host={host} />
          <AntigravityLine limits={limits} host={host} />
          <TelegramLine host={host} />
        </div>
      </FitRows>
      <SystemReadings host={host} />
      <div ref={setHost} data-system-panels="" className="absolute inset-0 pointer-events-none [&>*]:pointer-events-auto" />
    </div>
  );
}
