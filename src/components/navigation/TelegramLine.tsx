"use client";

import { Send } from "lucide-react";
import { createPortal } from "react-dom";

import { useLocale } from "@/lib/i18n";

import { Loader2 } from "../icons";
import { useTelegramRow } from "../TelegramConnect";
import { WHOLE_LINE } from "./AccountLine";
import { useOutsidePress } from "./useFlyout";

/** The Telegram connection, last among the accounts: its state, and the personal account and the bot behind it. */
export function TelegramLine({ host }: { host: HTMLElement | null }) {
  const { t } = useLocale();
  const { open, setOpen, triggerRef, statusText, dot, signingIn, panel } = useTelegramRow();
  useOutsidePress(open, "[data-engine-panel=\"telegram\"], [data-telegram-line]", () => setOpen(false));
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-telegram-line=""
        data-system-line=""
        data-snap=""
        data-counted=""
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t("telegram.rowAria")}
        title={`${t("telegram.title")} · ${statusText}`}
        onClick={() => setOpen((value) => !value)}
        className={WHOLE_LINE}
      >
        <span data-meter-name="" className="text-[11.5px] font-semibold text-primary">{t("telegram.title")}</span>
        <Send className="h-3 w-3 shrink-0 text-muted" aria-hidden />
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {signingIn ? <Loader2 className="h-3 w-3 animate-spin text-accent motion-reduce:animate-none" aria-hidden /> : null}
          <span className="text-[11px] text-muted">{statusText}</span>
          {dot}
        </span>
      </button>
      {panel && host ? createPortal(<div data-engine-panel="telegram">{panel}</div>, host) : null}
    </>
  );
}
