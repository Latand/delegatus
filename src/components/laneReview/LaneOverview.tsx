"use client";

import { ArrowUpRight } from "lucide-react";
import { Fragment, useLayoutEffect, useRef } from "react";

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
  // Fit whole lines at both scroll limits, including the phone safe area.
  useLayoutEffect(() => {
    const area = scrollRef.current;
    const content = area?.firstElementChild as HTMLElement | null;
    const rows = area?.querySelectorAll<HTMLElement>("[data-lane-review-rows]");
    const last = rows?.[rows.length - 1];
    const title = last?.previousElementSibling;
    const end = last?.lastElementChild;
    if (!area || !content || !rows || !last || !title || !end || typeof ResizeObserver === "undefined") return;
    const align = () => {
      // Measure from the content origin so resizing while scrolled gives
      // the same opening inset. A wrapped row can span several lines.
      const bounds = content.getBoundingClientRect();
      const bottom = bounds.top + area.clientHeight;
      let inset = 0;
      for (const block of rows) {
        const rect = block.getBoundingClientRect();
        if (rect.top >= bottom || rect.bottom <= bottom) continue;
        for (const row of block.children) {
          const box = row.getBoundingClientRect();
          if (box.bottom <= bottom) continue;
          const height = parseFloat(getComputedStyle(block).lineHeight);
          if (box.top < bottom && height) {
            inset = (bottom - box.top) % height;
            if (inset > height / 2 && !phone) inset -= height;
          }
          break;
        }
      }
      const gap = bounds.bottom - end.getBoundingClientRect().bottom;
      const room = area.clientHeight - title.clientHeight - gap;
      const line = parseFloat(getComputedStyle(last).lineHeight);
      content.style.marginTop = inset ? `${inset}px` : "";
      area.style.paddingBottom = room > 0 && last.clientHeight > room && line ? `${room % line}px` : "";
    };
    const observer = new ResizeObserver(align);
    observer.observe(area, { box: "border-box" });
    observer.observe(content);
    return () => {
      observer.disconnect();
      content.style.marginTop = "";
      area.style.paddingBottom = "";
    };
  }, [summary, phone]);
  const { pictures } = story;
  const { total, uncommitted } = summary;
  const pending = uncommitted ? t("laneReview.uncommitted", { count: uncommitted }) : null;
  const nothing = pending ?? t("laneReview.empty");
  return (
    <div ref={scrollRef} data-preview-scroll="" data-lane-review-overview="" className="min-h-0 flex-1 touch-pan-y overflow-y-auto overflow-x-hidden">
      {!total && !pictures.length ? <Notice phone={phone} say={nothing} mark="empty" /> : (
        <div className={`flex w-full flex-col gap-5 ${phone ? "px-4 pb-[calc(1.5rem+var(--sheet-foot,0px))] pt-2" : "px-7 pb-3 pt-5"}`}>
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
              {pending ? <p className="text-body text-secondary" data-lane-review-uncommitted="">{pending}</p> : null}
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
