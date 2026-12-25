"use client";

import { Waiting, type PaneZoom } from "@/components/preview/previewControls";
import type { TFunction } from "@/lib/i18n";
import { LaneFileView, LanePictureView } from "./LaneFileView";
import { LaneOverview } from "./LaneOverview";
import { Refusal } from "./laneReviewParts";
import type { LaneReview } from "./useLaneReview";

const ignore = () => {};

/** What the review shows in either shell: why it cannot, the wait, the open
    file or picture, or the first page. */
export function LaneReviewBody({ t, review, phone, onBack, onZoom = ignore }: { t: TFunction; review: LaneReview; phone: boolean; onBack: () => void; onZoom?: (zoom: PaneZoom | null) => void }) {
  const { load, summary, story, page, address, step } = review;
  if (load.kind === "error") return <Refusal t={t} failure={load.failure} phone={phone} onRetry={review.retry} />;
  /* The words and the files arrive together, so the list does not move under the pointer. */
  if (!summary || !story.settled) return <Waiting />;
  if (page?.file) {
    return (
      <LaneFileView
        key={page.key}
        t={t}
        file={page.file}
        face={review.face}
        address={address}
        entry={review.entry}
        phone={phone}
        onWhole={review.openWhole}
        onAgain={review.readAgain}
        onStep={step}
        onBack={onBack}
        onZoom={onZoom}
      />
    );
  }
  if (page && address) return <LanePictureView key={page.key} name={page.path} file={address} phone={phone} onStep={step} onBack={onBack} onZoom={onZoom} />;
  return <LaneOverview t={t} story={story} pages={review.pages} summary={summary} phone={phone} onOpen={review.show} onStep={step} />;
}
