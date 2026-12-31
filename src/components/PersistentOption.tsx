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
  const { t } = useLocale();
  const offered = usePersistentOffer({ engine, model, account, project });
  if (!offered && effort !== PERSISTENT_EFFORT) return null;
  return (
    <optgroup label={t("reasoningTier.persistentHint")}>
      <option value={PERSISTENT_EFFORT}>{t("reasoningTier.persistent")}</option>
    </optgroup>
  );
}
