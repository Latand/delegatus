"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";

import { AgentMappingTable, type MappingMemory } from "@/components/onboarding/AgentMappingTable";
import { useAntigravityAccount } from "@/components/onboarding/AntigravityAccount";
import { antigravityEngineStatus, EnginesStep, engineStatus } from "@/components/onboarding/EnginesStep";
import { useCliPresence, useHostPlatform, useNow } from "@/components/onboarding/programPresence";
import { useAgentInstall } from "@/components/onboarding/useAgentInstall";
import { useEngineAccounts } from "@/hooks/useEngineAccounts";
import { useLocale } from "@/lib/i18n";
import type { RoleEngine } from "@/lib/roles/types";

/*
 * «Agent mapping» as a page of Settings' «Roles and workers» section
 * (docs/design/settings-redo/build-brief.md §2: a row's page opens in the
 * section's place, under the back row). The table is the guide's own; what it
 * knows of each engine comes from the same producer the guide uses
 * (`engineStatus`), so an account read that is out or failed leaves the engine
 * unknown and nothing warns about it. Its sign-in action opens the Accounts
 * page beside it, whose back row returns here.
 */

/** Where the window keeps the table's view while the person is on the Accounts page, or while the phone's back gesture
    takes the sheet down and brings it back: the window outlives the page. */
export const MappingMemoryContext = createContext<MappingMemory | undefined>(undefined);

export function AgentMappingPage({ phone, onConnect }: { phone: boolean; onConnect: (engine: RoleEngine, row?: string) => void }) {
  const { t } = useLocale();
  const memory = useContext(MappingMemoryContext);
  const claude = useEngineAccounts("claude");
  const codex = useEngineAccounts("codex");
  /* What was known of Antigravity when the page was left. It stays until the read made on return answers, so the page
     comes back as it stood, at the height its scroll was taken at. */
  const [known] = useState(() => memory?.readAntigravity() ?? null);
  /* An installed `agy` with no sign-in recorded gets the guide's one automatic check, once per opening of the mapping. */
  const antigravity = useAntigravityAccount({ autoProbe: !known });
  const read = antigravityEngineStatus(antigravity, antigravity.cli);
  useEffect(() => { if (antigravity.loaded && !antigravity.probing) memory?.keepAntigravity(read); });
  /* The command's presence rides on the same accounts read the stores make; Antigravity's on its own record. */
  const statuses = {
    claude: engineStatus(claude, claude.cli ?? null),
    codex: engineStatus(codex, codex.cli ?? null),
    antigravity: known && !antigravity.loaded ? known : read,
  };
  const retry = () => Promise.all([claude.refresh(), codex.refresh(), antigravity.reload()]);
  return (
    <div data-header-menu-page="agent-mapping" className={phone ? "px-4 pb-4 pt-3" : "px-5 pb-4 pt-3"}>
      <p data-settings-unit="" className="mb-3 text-body leading-[1.45] text-secondary">{t("onboarding.agents.leadStandalone")}</p>
      <AgentMappingTable statuses={statuses} layout={phone ? "card" : "table"} onConnect={onConnect} onRetry={retry} framed={false} memory={memory} />
    </div>
  );
}

/** The Accounts rows the guide's first step draws, as the page the mapping's sign-in opens, landing on the engine asked for. */
export function MappingAccountsPage({ phone, engine }: { phone: boolean; engine: RoleEngine | null }) {
  const claude = useEngineAccounts("claude");
  const codex = useEngineAccounts("codex");
  const { cli, installs, recheck } = useCliPresence();
  const antigravity = useAntigravityAccount({ autoProbe: true });
  const install = useAgentInstall(() => Promise.all([recheck(), claude.refresh(), codex.refresh(), antigravity.reload()]));
  const now = useNow();
  const platform = useHostPlatform();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  /* The engine whose row takes focus once it has an action; spent when it has. */
  const focusFor = useRef<RoleEngine | null>(engine);
  /* The engine's own row, its action focused: Sign in, Add an account, Check sign-in, or the first control past the status
     dot. A row still loading has none and is tried again when it settles. */
  useEffect(() => {
    if (!root || !focusFor.current) return;
    const card = root.querySelector<HTMLElement>(`[data-onboarding-engine="${focusFor.current}"]`);
    if (!card) return;
    const control = card.querySelector<HTMLElement>("[data-antigravity-check], [data-onboarding-row-action]:not([disabled])")
      ?? card.querySelector<HTMLElement>("button:not([disabled]):not([data-settings-dot]), a[href], input, select");
    if (!control) return;
    card.scrollIntoView?.({ block: "nearest" });
    control.focus({ preventScroll: true });
    focusFor.current = null;
  }, [root, claude.status, codex.status, cli, antigravity.loaded]);
  return (
    <div ref={setRoot} data-header-menu-page="mapping-accounts" className={phone ? "px-4 pb-4 pt-3" : "px-5 pb-4 pt-3"}>
      <EnginesStep
        heading={false}
        framed={false}
        claude={claude}
        codex={codex}
        antigravity={antigravity}
        cli={{ claude: cli.claude ?? claude.cli ?? null, codex: cli.codex ?? codex.cli ?? null, antigravity: cli.antigravity }}
        installs={installs}
        install={install}
        now={now}
        platform={platform}
        onRecheck={() => Promise.all([recheck(), claude.refresh(), codex.refresh()])}
      />
    </div>
  );
}
