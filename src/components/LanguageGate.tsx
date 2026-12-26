"use client";

import type { ReactNode } from "react";

import { FailureToast } from "@/components/onDemand/onDemand";
import { useLanguage } from "@/lib/i18n";

/** Holds a page back until the reader's language is here, so its first words
    are in that language. The board has a shell of its own for this wait (`BootShell`). */
export function LanguageGate({ children }: { children: ReactNode }) {
  return useLanguage().ready ? children : null;
}

/** Mounted once for every page: a language that did not download, on opening
    the page or on the switch, says so and is asked for again. */
export function LanguageFailure() {
  return <FailureToast failure={useLanguage().failure} />;
}
