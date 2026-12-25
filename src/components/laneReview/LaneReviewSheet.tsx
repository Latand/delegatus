"use client";

import { ArrowLeft, ChevronLeft, ChevronRight, X } from "lucide-react";
import { useCallback, useRef } from "react";
import { createPortal } from "react-dom";

import { above } from "@/components/layers";
import { useModalLayer } from "@/components/modalLayer";
import { FileName, FolderName, QuietButton, type PaneZoom } from "@/components/preview/previewControls";
import { scrollByKey, typesInto, useSheetKeys } from "@/components/preview/useSheetKeys";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { useLocale } from "@/lib/i18n";
import type { FetchPort } from "./client";
import { LaneReviewBody } from "./LaneReviewBody";
import { FaceButton, LaneFileList, splitPath, WholeButton } from "./laneReviewParts";
import { useLaneReview } from "./useLaneReview";

/* What a lane changed, on a computer (docs/design/lane-diff-comments.md §4). It
   opens on what the agent did in words and pictures, then the files. A file
   fills the sheet beside the list of the others. It is for reading: what should
   change is said in the chat. */

export function LaneReviewSheet({ pipelineId, title, onClose, fetchPort }: { pipelineId: string; title: string; onClose: () => void; fetchPort?: FetchPort }) {
  const { t } = useLocale();
  const sheetRef = useRef<HTMLElement | null>(null);
  const zoomRef = useRef<PaneZoom | null>(null);
  const onZoom = useCallback((zoom: PaneZoom | null) => { zoomRef.current = zoom; }, []);
  /* The row or the picture that opened the file takes the focus back; a file takes it to the sheet. */
  const onShown = useCallback((opener: HTMLElement | null) => (opener ?? sheetRef.current)?.focus({ preventScroll: !opener }), []);
  const review = useLaneReview({ pipelineId, fetchPort, rootRef: sheetRef, onShown });
  const { pages, at, page, show, step } = review;

  /* Escape takes one step back: to the first page, then out of the sheet. */
  const back = () => (page ? show(null) : onClose());
  const isTop = useModalLayer({ containerRef: sheetRef, onClose: back });
  useOverlayEscape(back, true, isTop);
  useSheetKeys(sheetRef, isTop, (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || typesInto(event.target)) return false;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") { step(event.key === "ArrowRight" ? 1 : -1); return true; }
    if (event.key === "+" || event.key === "=") { zoomRef.current?.by(1.25); return true; }
    if (event.key === "-") { zoomRef.current?.by(1 / 1.25); return true; }
    if (event.key === "0") { zoomRef.current?.reset(); return true; }
    const scroller = sheetRef.current?.querySelector<HTMLElement>("[data-preview-scroll]");
    const by = scroller ? scrollByKey(event, scroller, sheetRef.current) : null;
    if (!scroller || !by) return false;
    scroller.scrollBy({ top: by });
    return true;
  });

  return createPortal(
    <div
      className="fixed inset-0 flex justify-center bg-black/40 p-3"
      style={{ zIndex: above("reader") }}
      data-lane-review-scrim=""
      onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <section
        ref={sheetRef}
        tabIndex={-1}
        className={`flex min-h-0 w-full flex-col overflow-hidden rounded-surface border border-border bg-card shadow-2 focus-visible:outline-none ${review.summary?.pullRequest ? "max-w-[620px] self-center" : review.summary?.diffs === null ? "max-h-full max-w-[820px] self-center" : "max-w-[1480px]"}`}
        role="dialog"
        aria-modal="true"
        aria-label={t("laneReview.sheetAria", { title })}
        data-lane-review={pipelineId}
        data-lane-review-state={review.state}
      >
        <div className="flex h-12 shrink-0 items-center gap-0.5 border-b border-border px-2" data-lane-review-bar="">
          {page ? (
            <>
              <QuietButton label={t("laneReview.back")} mobile={false} data-lane-review-back="" onClick={() => show(null)}><ArrowLeft aria-hidden /></QuietButton>
              <h2 className="flex min-w-0 flex-1 items-baseline gap-2.5 px-1.5" title={page.path}>
                <FileName name={splitPath(page.path).name} className="max-w-full shrink-0 text-title font-semibold text-primary" />
                <FolderName folder={splitPath(page.path).folder} className="text-ui text-secondary" />
              </h2>
              <span className="flex shrink-0 items-center lg:hidden">
                <QuietButton label={t("preview.previousFile")} mobile={false} onClick={() => step(-1)}><ChevronLeft aria-hidden /></QuietButton>
                <span className="px-1 text-ui tabular-nums text-secondary" aria-label={t("preview.place", { at: at + 1, of: pages.length })} data-lane-review-place="">{at + 1} / {pages.length}</span>
                <QuietButton label={t("preview.nextFile")} mobile={false} disabled={at === pages.length - 1} onClick={() => step(1)}><ChevronRight aria-hidden /></QuietButton>
              </span>
              {review.offered.length > 1 ? <FaceButton t={t} face={review.face} phone={false} onFace={review.turn} /> : null}
              {review.openWhole ? <WholeButton t={t} phone={false} onWhole={review.openWhole} /> : null}
            </>
          ) : <h2 className="min-w-0 flex-1 truncate px-2.5 text-title font-semibold text-primary" title={title}>{title}</h2>}
          <QuietButton label={t("common.close")} mobile={false} data-sheet-close="" onClick={onClose}><X aria-hidden /></QuietButton>
        </div>
        <div className="flex min-h-0 flex-1">
          {page ? (
            <nav className="hidden w-[clamp(288px,23vw,328px)] shrink-0 overflow-y-auto border-r border-border lg:block" aria-label={t("laneReview.filesAria")}>
              <LaneFileList t={t} pages={pages} current={page.key} column phone={false} onOpen={(key) => show(key)} />
            </nav>
          ) : null}
          <LaneReviewBody t={t} review={review} phone={false} onBack={back} onZoom={onZoom} />
        </div>
      </section>
    </div>,
    document.body,
  );
}
