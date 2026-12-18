"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import { useId, useState } from "react";

import { useLocale } from "@/lib/i18n";

import { ExplainerPlayer } from "./ExplainerPlayer";

/** "How Legatus works" under the Legatus switch (design §10): closed until the person opens it, and it plays as it opens. */
export function LegatusExplainer() {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const region = useId();
  return (
    <div className="flex flex-col gap-2 border-t border-border py-2">
      <button
        type="button"
        data-xp-disclosure=""
        aria-expanded={open}
        aria-controls={open ? region : undefined}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-8 items-center gap-1.5 self-start rounded-control text-ui font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 pointer-coarse:min-h-11"
      >
        {open ? <ChevronUp aria-hidden className="h-4 w-4" /> : <ChevronDown aria-hidden className="h-4 w-4" />}
        {t("onboarding.show.legatus.title")}
      </button>
      {open ? <div id={region} className="pb-1"><ExplainerPlayer show="legatus" autoplay="now" /></div> : null}
    </div>
  );
}
