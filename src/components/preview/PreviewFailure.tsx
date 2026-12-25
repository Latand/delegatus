"use client";

import { Check, Copy } from "lucide-react";
import { useRef, useState } from "react";

import { useLocale } from "@/lib/i18n";

import { formatBytes, RETRYABLE, type ArtifactFailure } from "./artifactResource";
import { FOCUS, QuietButton } from "./previewControls";
import { useDocumentHand } from "./useDocumentHand";

/**
 * Why there is nothing to see: one sentence with the reason, one with what to
 * do, and the address the link named, so a wrong link shows for what it is and
 * can be handed back to the agent that wrote it.
 */
export function PreviewFailure({ failure, path, size, mobile, onReload, onStep }: {
  failure: ArtifactFailure;
  path: string;
  size: number | null;
  mobile: boolean;
  onReload: () => void;
  onStep: (direction: -1 | 1) => void;
}) {
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /* A refused file is still one of several: the finger steps past it. */
  useDocumentHand(scrollRef, { min: 1, max: 1, onStep });
  const why = failure === "oversized" && size !== null
    ? t("preview.why.oversizedBy", { size: formatBytes(size) })
    : t(`preview.why.${failure}`);
  return (
    <div ref={scrollRef} data-preview-scroll="" className={`flex min-h-0 flex-1 flex-col items-center overflow-y-auto py-[14vh] ${mobile ? "px-4" : "px-6"}`} role="alert" data-preview-failure={failure}>
      <div className="flex w-full max-w-[440px] flex-col items-start gap-2">
        <p className="text-title font-semibold leading-snug text-primary">{why}</p>
        <p className="text-body leading-relaxed text-secondary">{t(`preview.do.${failure}`)}</p>
        {RETRYABLE.has(failure) ? (
          <button
            type="button"
            className={`mt-2 rounded-control bg-accent px-4 text-body font-semibold text-white hover:opacity-90 ${FOCUS} ${mobile ? "h-11" : "h-9"}`}
            onClick={onReload}
          >
            {t("preview.reload")}
          </button>
        ) : null}
        <div className="mt-4 flex w-full items-start gap-1 border-t border-border pt-3">
          <code data-preview-failure-path className={`min-w-0 flex-1 break-all font-mono text-ui text-secondary ${mobile ? "py-3" : "py-2"}`}>{path}</code>
          <QuietButton
            label={t(copied ? "preview.pathCopied" : "preview.copyPath")}
            mobile={mobile}
            onClick={() => { void navigator.clipboard?.writeText(path).then(() => setCopied(true), () => {}); }}
          >
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          </QuietButton>
        </div>
      </div>
    </div>
  );
}
