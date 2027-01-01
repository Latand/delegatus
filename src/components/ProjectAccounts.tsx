"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useAccountIdentityVersion, useAccountLimitsVersion, useEngineAccounts } from "@/hooks/useEngineAccounts";

import { EngineAccountSwitch, type EngineAccountSwitchAppearance } from "./EngineAccountSwitch";
import { ProjectAccountsPanel, ProjectAccountsPanelFrame } from "./ProjectAccountsPanel";
import { EMPTY_PROJECT_ACCOUNTS, projectAccountsStore, type ProjectAccountsSnapshot, type ProjectAccountsStore } from "./projectAccountsStore";
import type { ProjectAccountsEngine } from "./projectAccountsView";

/** The project's account view, read on open, every 30 seconds, and whenever an
    engine's accounts or their limits change: a removal drops the account's
    bindings, and a new reading can move the next launch. */
function useProjectAccounts(project: string): { store: ProjectAccountsStore; snapshot: ProjectAccountsSnapshot } {
  const store = useMemo(() => projectAccountsStore(project), [project]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, () => EMPTY_PROJECT_ACCOUNTS);
  const claudeAccounts = useAccountIdentityVersion("claude");
  const codexAccounts = useAccountIdentityVersion("codex");
  const claudeLimits = useAccountLimitsVersion("claude");
  const codexLimits = useAccountLimitsVersion("codex");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((current) => current + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { void store.read(); }, [store, claudeAccounts, codexAccounts, claudeLimits, codexLimits, tick]);
  return { store, snapshot };
}

/** The project's account switches: one per engine, each opening the project's own list. */
export function ProjectAccounts({ project, appearance }: { project: string; appearance?: EngineAccountSwitchAppearance }) {
  const { store, snapshot } = useProjectAccounts(project);
  return <ProjectAccountsStrip store={store} snapshot={snapshot} appearance={appearance} />;
}

/** The engines a project's accounts can be chosen for. A view that could not be
    read keeps both, so the panel can say so and read again. */
export function offeredProjectEngines(snapshot: ProjectAccountsSnapshot): ProjectAccountsEngine[] {
  if (snapshot.hidden) return [];
  if (!snapshot.view) return snapshot.failed ? ["claude", "codex"] : [];
  return snapshot.view.engines.filter((view) => view.restricted || view.allowed.length > 0 || view.carrying.length > 0).map((view) => view.engine);
}

/** The rendering half, separated so it can be exercised without a fetch. */
export function ProjectAccountsStrip({ store, snapshot, appearance }: { store: ProjectAccountsStore; snapshot: ProjectAccountsSnapshot; appearance?: EngineAccountSwitchAppearance }) {
  const shown = offeredProjectEngines(snapshot);
  if (!shown.length) return null;
  return (
    /* In the header bar the switches are one group, 8 px apart; in its ⋯ menu, one row per engine. */
    <div
      data-project-accounts={store.project}
      className={appearance === "menu" ? "flex flex-col gap-0.5" : `flex min-w-0 shrink-0 items-center ${appearance === "bar" ? "gap-2" : "gap-1"}`}
    >
      {shown.map((engine) => (
        <EngineAccountSwitch key={engine} engine={engine} appearance={appearance} project={{ store, snapshot }} />
      ))}
    </div>
  );
}

/** The same panel on a phone, opened from the board's ⋯ (mobile v2 §3.1). */
export function MobileProjectAccountsSheet({ project, engine, onClose }: { project: string; engine: ProjectAccountsEngine; onClose: () => void }) {
  const { store, snapshot } = useProjectAccounts(project);
  const state = useEngineAccounts(engine);
  return (
    <ProjectAccountsPanelFrame phone onClose={onClose}>
      <ProjectAccountsPanel state={state} store={store} snapshot={snapshot} phone onClose={onClose} />
    </ProjectAccountsPanelFrame>
  );
}
