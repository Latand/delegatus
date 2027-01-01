"use client";

import { usePersistentOffer } from "@/components/codexTierOffer";
import { PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { useLocale } from "@/lib/i18n";

/**
 * Persistent mode inside a reasoning select: a group of its own after the
 * levels, headed by what the mode does. Shown while it is chosen, and otherwise
 * only where Codex offers it (see `usePersistentOffer` for `account`).
 */
export function PersistentOption({ engine, model, effort, account = "*", project }: {
  engine: string; model: string; effort: string; account?: string; project?: string | null;
}) {
  const offered = usePersistentOffer({ engine, model, account, project });
  return <PersistentGroup shown={offered || effort === PERSISTENT_EFFORT} />;
}

/** The option itself, for a picker whose own catalog already says where the mode is offered. */
export function PersistentGroup({ shown }: { shown: boolean }) {
  const { t } = useLocale();
  if (!shown) return null;
  return (
    <optgroup label={t("reasoningTier.persistentHint")}>
      <option value={PERSISTENT_EFFORT}>{t("reasoningTier.persistent")}</option>
    </optgroup>
  );
}
