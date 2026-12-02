"use client";

import { setBoardShade, useBoardShade } from "@/lib/boardShade";
import { useLocale } from "@/lib/i18n";

import { SwitchRow } from "./settingsRows";

/** Settings → Appearance: the mascot's shade behind the dark board, kept on this device. */
export function BoardShadeRow() {
  const { t } = useLocale();
  const on = useBoardShade();
  return (
    <SwitchRow
      attrs={{ "data-board-shade-setting": String(on) }}
      label={t("settings.appearance.shade")}
      hint={t("settings.appearance.shadeHint")}
      enabled={on}
      onToggle={() => setBoardShade(!on)}
    />
  );
}
