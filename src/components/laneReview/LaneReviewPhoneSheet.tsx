"use client";

import { ArrowLeft } from "lucide-react";
import { useCallback, useRef } from "react";

import { MobileSheet } from "@/components/mobile/MobileSheet";
import { FileName, FolderName, QuietButton } from "@/components/preview/previewControls";
import { useLocale } from "@/lib/i18n";
import type { FetchPort } from "./client";
import { LaneReviewBody } from "./LaneReviewBody";
import { FaceButton, splitPath, WholeButton } from "./laneReviewParts";
import { useLaneReview } from "./useLaneReview";

/* What a lane changed, on a phone (docs/design/lane-diff-comments.md §4): the
   same first page and the same files as on a computer, each taking the whole
   screen, with a sideways swipe between them. */

export function LaneReviewPhoneSheet({ pipelineId, onClose, fetchPort }: { pipelineId: string; onClose: () => void; fetchPort?: FetchPort }) {
  const { t } = useLocale();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /* Back on the first page, what was pressed there is on the screen again. */
  const onShown = useCallback((opener: HTMLElement | null) => opener?.scrollIntoView({ block: "center" }), []);
  const review = useLaneReview({ pipelineId, fetchPort, rootRef: bodyRef, onShown });
  const { pages, at, page, show } = review;
  const back = () => (page ? show(null) : onClose());

  const named = page ? splitPath(page.path) : null;
  return (
    <MobileSheet
      name="changes"
      title={named?.name ?? t("laneReview.what")}
      full={!review.summary?.pullRequest}
      toEdge
      titleHidden={page !== null}
      onClose={onClose}
      onEscape={back}
      extra={named ? (
        /* The header's own row: it takes the width the hidden title leaves. The
           second line tells apart files that share a name. */
        <div className="-ml-3 flex min-w-0 flex-[1_1_100%] items-center gap-0.5">
          <QuietButton label={t("laneReview.back")} mobile data-lane-review-back="" onClick={() => show(null)}><ArrowLeft aria-hidden /></QuietButton>
          <div className="flex min-w-0 flex-1 flex-col justify-center" data-lane-review-named="">
            <FileName name={named.name} className="text-title font-semibold leading-tight text-primary" />
            <div className="flex min-w-0 gap-2 text-ui leading-tight text-secondary">
              <span className="shrink-0 tabular-nums" aria-label={t("preview.place", { at: at + 1, of: pages.length })} data-lane-review-place="">{at + 1} / {pages.length}</span>
              <FolderName folder={named.folder} />
            </div>
          </div>
          {review.offered.length > 1 ? <FaceButton t={t} face={review.face} phone onFace={review.turn} /> : null}
          {review.openWhole ? <WholeButton t={t} phone onWhole={review.openWhole} /> : null}
        </div>
      ) : undefined}
    >
      <div ref={bodyRef} className="flex h-full flex-col [--sheet-foot:env(safe-area-inset-bottom)]" data-mobile2-lane-review={pipelineId} data-lane-review-state={review.state}>
        <LaneReviewBody t={t} review={review} phone onBack={back} />
      </div>
    </MobileSheet>
  );
}
