"use client";

import { useEffect, useRef, useState } from "react";

import { useAccountIdentityVersion, useAccountLimitsVersion } from "@/hooks/useEngineAccounts";

import { EngineAccountSwitch, type EngineAccountSwitchAppearance } from "./EngineAccountSwitch";
import { parseProjectAccountsView, type ProjectAccountsView } from "./projectAccountsView";

export { parseProjectAccountsView, type ProjectAccountsEngineView, type ProjectAccountsView } from "./projectAccountsView";

/**
 * The project side of #1279's relation: which accounts this project may use,
 * which of them are carrying its work right now, and which were deliberately
 * chosen from outside that set.
 *
 * It stays silent for a project that is neither fenced nor busy. Relevant
 * engines each get one compact active-account switch; project pool, carrier,
 * and out-of-pool detail moves into that switch's panel (#1331).
 */
export function ProjectAccounts({ project, appearance }: { project: string; appearance?: EngineAccountSwitchAppearance }) {
  const [result, setResult] = useState<{ revision: string; view: ProjectAccountsView } | null>(null);
  /* A removal drops the account's bindings, so the strip reads again when an
     engine's accounts change; it clears only for another project, so an
     accounts panel open under it stays open through the re-read. */
  const claudeAccounts = useAccountIdentityVersion("claude");
  const codexAccounts = useAccountIdentityVersion("codex");
  const claudeLimits = useAccountLimitsVersion("claude");
  const codexLimits = useAccountLimitsVersion("codex");
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const shownProject = useRef<string | null>(null);
  const revision = JSON.stringify([project, claudeAccounts, codexAccounts, claudeLimits, codexLimits, refreshEpoch]);

  useEffect(() => {
    const timer = setInterval(() => setRefreshEpoch((current) => current + 1), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let live = true;
    if (shownProject.current !== project) {
      shownProject.current = project;
      setResult(null);
    }
    void (async () => {
      try {
        const response = await fetch(`/api/account-project-bindings?project=${encodeURIComponent(project)}`, { cache: "no-store" });
        if (!response.ok) return;
        const parsed = parseProjectAccountsView(await response.json());
        if (live && parsed && parsed.project === project) setResult({ revision, view: parsed });
      } catch {
        // A failed read leaves the strip absent rather than guessing at a fence.
      }
    })();
    return () => { live = false; };
  }, [project, claudeAccounts, codexAccounts, claudeLimits, codexLimits, refreshEpoch, revision]);

  return <ProjectAccountsStrip view={result?.view.project === project ? result.view : null} appearance={appearance} onChanged={() => setRefreshEpoch((current) => current + 1)} />;
}

/** The rendering half, separated so it can be exercised without a fetch. */
export function ProjectAccountsStrip({ view, appearance, onChanged }: { view: ProjectAccountsView | null; appearance?: EngineAccountSwitchAppearance; onChanged?: () => void }) {
  /* An unrestricted project with several accounts also gets its switch: the
     project's roles and ceilings are set in its panel. */
  const shown = (view?.engines ?? []).filter((engine) =>
    engine.restricted || engine.carrying.length > 0 || engine.outsidePool.length > 0 || engine.allowed.length > 1);
  if (!view || !shown.length) return null;
  return (
    /* In the header bar the switches are one group, 8 px apart; in its ⋯ menu, one row per engine. */
    <div
      data-project-accounts={view.project}
      className={appearance === "menu" ? "flex flex-col gap-0.5" : `flex min-w-0 shrink-0 items-center ${appearance === "bar" ? "gap-2" : "gap-1"}`}
    >
      {shown.map((engine) => (
        <EngineAccountSwitch
          key={engine.engine}
          engine={engine.engine}
          appearance={appearance}
          projectContext={{
            project: view.project,
            nextChosenAccountId: engine.nextChosenAccountId,
            restricted: engine.restricted,
            allowed: engine.allowed,
            carrying: engine.carrying,
            outsidePool: engine.outsidePool,
            fallbackIds: engine.fallbackIds,
            storedCeilings: engine.storedCeilings,
            ceilings: engine.ceilings,
            overCeiling: engine.overCeiling,
            ceilingsIgnored: engine.ceilingsIgnored,
            onChanged,
          }}
        />
      ))}
    </div>
  );
}
