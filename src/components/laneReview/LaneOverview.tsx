"use client";

import { ArrowUpRight } from "lucide-react";
import { Fragment, useRef } from "react";

import { useDocumentHand } from "@/components/preview/useDocumentHand";
import type { TFunction } from "@/lib/i18n";
import type { LaneChangeSummary } from "@/lib/pipelines/laneChanges";
import { DiffRows } from "./LaneFileView";
import { LanePictures } from "./LanePictures";
import { LaneFileList, LineCounts, Notice, PRIMARY, splitPath } from "./laneReviewParts";
import type { LaneStory } from "./useLaneChanges";
import type { LanePage } from "./useLanePages";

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
  const { pictures } = story;
  const { total, uncommitted } = summary;
  const nothing = t(uncommitted ? "laneReview.emptyYet" : "laneReview.empty", { count: uncommitted });
  return (
    <div ref={scrollRef} data-preview-scroll="" data-lane-review-overview="" className="min-h-0 flex-1 touch-pan-y overflow-y-auto overflow-x-hidden">
      {!total && !pictures.length ? <Notice phone={phone} say={nothing} mark="empty" /> : (
        <div className={`flex w-full flex-col gap-5 ${phone ? "px-4 pb-[calc(2rem+var(--sheet-foot,0px))] pt-2" : "px-7 py-5"}`}>
          {pictures.length ? <LanePictures t={t} pictures={pictures} phone={phone} onOpen={(picture) => onOpen(picture.key, true)} /> : null}
          {total ? (
            <section className={`flex flex-col ${phone ? "gap-2" : "gap-3"}`}>
              <h3 className="flex items-baseline gap-3 text-title font-semibold text-primary" data-lane-review-count="">
                {t("laneReview.files", { count: total })}
                <LineCounts added={summary.added} removed={summary.removed} className="text-body font-normal" both />
              </h3>
              <LaneFileList t={t} pages={pages} phone={phone} onOpen={(key) => onOpen(key)} below={(path) => {
                const diff = summary.diffs?.find(file => file.path === path);
                return diff?.hunks.length ? <DiffRows t={t} diff={diff} phone={phone} /> : null;
              }} />
              {uncommitted ? <p className="text-body text-secondary" data-lane-review-uncommitted="">{t("laneReview.uncommitted", { count: uncommitted })}</p> : null}
            </section>
          ) : <p className="text-title text-primary" data-lane-review-empty="">{nothing}</p>}
        </div>
      )}
    </div>
  );
}

/** A large comparison has no file pages or picture requests. */
export function LargeChange({ t, summary, phone }: { t: TFunction; summary: LaneChangeSummary; phone: boolean }) {
  const { total, added, removed, files, pullRequest } = summary;
  return (
    <div data-preview-scroll="" data-lane-review-large="" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className={`mx-auto flex max-w-[820px] flex-col gap-5 ${phone ? "p-4 pb-[calc(2rem+var(--sheet-foot,0px))]" : "p-7"}`}>
        <div className={`flex flex-wrap justify-between gap-4 ${phone && pullRequest ? "flex-col items-stretch" : "items-center"}`}>
          <h3 className="flex flex-wrap items-baseline gap-3 text-title font-semibold text-primary" data-lane-review-count="">
            {t("laneReview.files", { count: total })}
            <LineCounts added={added} removed={removed} className="text-title font-normal" both />
          </h3>
          {pullRequest ? (
            <a href={pullRequest} target="_blank" rel="noreferrer" data-lane-review-pr=""
              className={`${PRIMARY} inline-flex items-center justify-center gap-2 ${phone ? "h-11" : "h-9"}`}>
              {t("laneReview.github")} <ArrowUpRight aria-hidden className="size-4" />
            </a>
          ) : null}
        </div>
        {!pullRequest ? (
          <ul className="divide-y divide-border border-y border-border" data-lane-review-counts="">
            {files.map(file => {
              const { name, folder } = splitPath(file.path);
              return (
                <li key={file.path} className="flex min-h-11 flex-wrap items-center gap-x-3 py-2 text-ui [content-visibility:auto] [contain-intrinsic-size:auto_52px]">
                  <bdi className="min-w-0 whitespace-pre-wrap text-balance font-mono font-semibold text-primary [overflow-wrap:break-word]">
                    {name.split(/(?<=[a-z])(?=[A-Z])/).map((part, index) => (
                      <Fragment key={index}>{index ? <wbr /> : null}{part}</Fragment>
                    ))}
                  </bdi>
                  <span className="ml-auto shrink-0 text-secondary">
                    {file.binary ? t("laneReview.binary") : <LineCounts added={file.added} removed={file.removed} both={!file.added && !file.removed} />}
                  </span>
                  {folder ? <bdi className="w-full whitespace-pre-wrap text-secondary [overflow-wrap:break-word]">{folder}</bdi> : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
