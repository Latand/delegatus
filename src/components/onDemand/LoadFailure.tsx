"use client";

import { useEffect, useState } from "react";

import { FailureNotice } from "@/components/CatalogFailureNotice";
import { fileGone, type PartFailure } from "@/lib/client/part";
import { useLocale } from "@/lib/i18n";

/** A part of the page that did not download: try again, or reload when the
    file left the server with an update. Its texts are boot texts, so it can say
    that the language itself did not arrive. */
export function LoadFailure({ failure, className }: { failure: PartFailure; className?: string }) {
  const { t } = useLocale();
  const [gone, setGone] = useState<unknown>(null);
  const { cause } = failure;
  useEffect(() => {
    let live = true;
    void fileGone(cause).then((answer) => { if (live && answer) setGone(cause); });
    return () => { live = false; };
  }, [cause]);
  const outdated = gone !== null && gone === cause;
  return (
    <FailureNotice
      data-load-failure={outdated ? "outdated" : "retry"}
      title={t("load.failed")}
      body={t(outdated ? "load.outdated" : "load.failedBody")}
      action={t(outdated ? "selfUpdate.reconnect.reload" : "catalog.retry")}
      onAction={outdated ? () => window.location.reload() : failure.retry}
      className={className}
    />
  );
}
