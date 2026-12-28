"use client";

import { BookOpen } from "lucide-react";

import { Hint } from "@/components/Hint";
import { useLocale } from "@/lib/i18n";

/**
 * The composer's Context toggle (docs/design/composer-context-mode.md §3): a
 * word in the desktop's row of tools, beside the model. On the phone the same
 * choice is a switch in the «Next message» sheet.
 */
export function ContextToggle({ on, auto, disabledReason, onPress }: {
  on: boolean;
  /** Auto is deciding the mode, so the control says so. */
  auto: boolean;
  /** Why the toggle cannot be used; absent when it can. The button stays
      focusable and pressable so the caller can say the reason as text. */
  disabledReason?: string;
  onPress: () => void;
}) {
  const { t } = useLocale();
  return (
    <Hint label={disabledReason ?? t(on ? "composer.context.hintOn" : "composer.context.hintOff")}>
      <button
        type="button"
        data-composer-context-toggle={on ? "on" : "off"}
        aria-pressed={on}
        aria-label={t("composer.context.toggleAria")}
        aria-disabled={disabledReason ? true : undefined}
        onClick={onPress}
        className="fld-word fld-context"
      >
        <BookOpen aria-hidden />
        <span>{t("composer.context.toggle")}{auto ? ` · ${t("composer.context.autoBadge")}` : ""}</span>
      </button>
    </Hint>
  );
}
