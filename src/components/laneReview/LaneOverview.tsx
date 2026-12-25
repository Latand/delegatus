"use client";

import { useRef } from "react";

import { useDocumentHand } from "@/components/preview/useDocumentHand";
import type { TFunction } from "@/lib/i18n";
import type { LaneChangeSummary } from "@/lib/pipelines/laneChanges";
import { shortSha } from "./client";
import { LanePictures } from "./LanePictures";
import { LaneFileList, LineCounts, Notice } from "./laneReviewParts";
import type { LaneWords } from "./laneStory";
import type { LaneStory } from "./useLaneChanges";
import type { LanePage } from "./useLanePages";

/**
 * The review's first page: what the agent says it did, what it looks like,
 * then the files. Nothing here needs a diff to be understood.
 */
export function LaneOverview({ t, story, pages, summary, phone, onOpen, onStep }: {
  t: TFunction;
  story: LaneStory;
  pages: readonly LanePage[];
  summary: LaneChangeSummary;
  phone: boolean;
  onOpen: (key: string, tile?: boolean) => void;
  onStep: (direction: -1 | 1) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useDocumentHand(scrollRef, { min: 1, max: 1, onStep });
  const { words, pictures } = story;
  const { files, total, uncommitted } = summary;
  /* A list the server cut has no total to give. */
  const lines = files.length === total ? files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), { added: 0, removed: 0 }) : null;
  const nothing = t(uncommitted ? "laneReview.emptyYet" : "laneReview.empty", { count: uncommitted });
  /* What was compared, in words of its own: a finger has no hover. */
  const pair = <p className="font-mono text-ui text-secondary" data-lane-review-pair="">{shortSha(summary.base)} → {shortSha(summary.head)}</p>;
  const told = words !== null || pictures.length > 0;
  return (
    <div ref={scrollRef} data-preview-scroll="" data-lane-review-overview="" className="min-h-0 flex-1 touch-pan-y overflow-y-auto overflow-x-hidden">
      {!total && !told ? <Notice phone={phone} say={nothing} mark="empty">{pair}</Notice> : (
        <div className={`mx-auto flex w-full max-w-[1000px] flex-col ${phone ? "gap-5 px-4 pb-[calc(2rem+var(--sheet-foot,0px))] pt-2" : "gap-7 px-8 pb-10 pt-8"}`}>
          {words ? <Words t={t} words={words} phone={phone} /> : story.settled ? <p className="text-title text-secondary" data-lane-review-no-words="">{t("laneReview.noWords")}</p> : null}
          {pictures.length ? <LanePictures t={t} pictures={pictures} phone={phone} onOpen={(picture) => onOpen(picture.key, true)} /> : null}
          {total ? (
            <section className={`flex flex-col ${phone ? "gap-2" : "gap-3"}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h3 className="flex items-baseline gap-3 text-title font-semibold text-primary" data-lane-review-count="">
                  {t("laneReview.files", { count: total })}
                  {lines ? <LineCounts {...lines} className="text-body font-normal" /> : null}
                </h3>
                {pair}
              </div>
              <LaneFileList t={t} pages={pages} phone={phone} onOpen={(key) => onOpen(key)} />
              {total > files.length ? <p className="text-body text-secondary">{t("laneReview.moreFiles", { count: total - files.length })}</p> : null}
              {uncommitted ? <p className="text-body text-secondary" data-lane-review-uncommitted="">{t("laneReview.uncommitted", { count: uncommitted })}</p> : null}
            </section>
          ) : <div className="flex flex-col gap-2"><p className="text-title text-primary" data-lane-review-empty="">{nothing}</p>{pair}</div>}
        </div>
      )}
    </div>
  );
}

/** What the agent says it did, one paragraph under another, and further down
    what it says is left. */
function Words({ t, words, phone }: { t: TFunction; words: LaneWords; phone: boolean }) {
  const paragraphs = words.text?.split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean) ?? [];
  const prose = "text-title leading-relaxed text-primary [overflow-wrap:anywhere]";
  return (
    <section className="flex max-w-[72ch] flex-col gap-2" data-lane-review-words="">
      {words.headline ? <h3 className={`font-bold leading-tight text-primary [overflow-wrap:anywhere] ${phone ? "text-[20px]" : "text-[22px]"}`}>{words.headline}</h3> : null}
      {paragraphs.map((text, at) => <p key={at} className={`whitespace-pre-line ${prose}`}>{text}</p>)}
      {words.left ? <p className={`${prose} ${paragraphs.length ? "mt-3" : ""}`} data-lane-review-left=""><span className="font-semibold">{t("laneReview.left")}</span> {words.left}</p> : null}
    </section>
  );
}
