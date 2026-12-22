"use client";

import { ChevronDown } from "lucide-react";
import { useState } from "react";

import { useLocale } from "@/lib/i18n";

import { useLimitsSnapshot } from "../limitsSnapshot";
import { AntigravityLine } from "./AntigravityLine";
import { CopilotLines } from "./CopilotLines";
import { EngineAccountLines } from "./EngineAccountLines";
import { MemoryLine } from "./MemoryLine";
import { SYSTEM_FOLDED_STORAGE_KEY, useStoredChoice } from "./storedChoice";
import { WholeRows } from "./WholeRows";

/**
 * The foot of the sidebar: every account with what is left of its week, then
 * memory and the processor. Folded it is one row with no number, no plan and
 * no account name, because it is put away while somebody else watches the
 * screen; its polls stop with it.
 */
export function SystemBlock() {
  const { t } = useLocale();
  const [folded, toggle] = useStoredChoice(SYSTEM_FOLDED_STORAGE_KEY, "folded", "open");
  return (
    <section aria-label={t("nav.system")} data-system={folded ? "folded" : "open"} className="relative shrink-0 border-t border-border px-2 py-1">
      <button
        type="button"
        data-system-toggle=""
        aria-expanded={!folded}
        onClick={toggle}
        className="flex h-7 w-full items-center gap-2 rounded-control px-2 text-left text-ui font-medium text-secondary hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      >
        <span className="flex-1">{t("nav.system")}</span>
        {folded ? null : <span className="text-label font-normal text-muted">{t("nav.weekLeft")}</span>}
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
    <div data-system-lines="" className="pb-1">
      {/* Ten lines at most; more of them scroll, and the line below says how many. */}
      <div className="flex max-h-[232px] flex-col">
        <WholeRows of="account">
          <div>
            <EngineAccountLines engine="claude" label="Claude" limits={limits} host={host} />
            <EngineAccountLines engine="codex" label="Codex" limits={limits} host={host} />
            <CopilotLines limits={limits} host={host} />
            <AntigravityLine limits={limits} host={host} />
          </div>
        </WholeRows>
      </div>
      <MemoryLine host={host} />
      <div ref={setHost} data-system-panels="" className="absolute inset-0 pointer-events-none [&>*]:pointer-events-auto" />
    </div>
  );
}
