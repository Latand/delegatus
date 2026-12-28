"use client";

import { memo } from "react";

import { recordOf, type Row } from "../items";
import { GalleryOwnerProvider } from "../Lightbox";
import { AloneCall, BlockRows, detailKey } from "./Calls";
import { AnswerRow, CardRow, MessageRow, NoticeRow, PicturesRow, ThoughtRow, UnknownRow, VisualRow } from "./Messages";

/* One row of the timeline: an item, or a block of calls. Memoized, and handed
   the same objects while nothing about it changed, so a new item draws itself
   and nothing else. */

export interface RowProps {
  row: Row;
  /** The reader's open steps among this row's calls. */
  opened: ReadonlySet<string>;
  /** The reader is inside this block, so it stays open under them. */
  held?: boolean;
  /** An answer that goes on from the one above; `whole` is all of an answer
      whose first part stands here, `wholeMs` the turn it closed. */
  continues?: boolean;
  whole?: string;
  wholeMs?: number | null;
  /** The row below, where a figure meets an answer or another figure. */
  next?: "answer" | "visual";
  /** What Read aloud says for this answer, and the answer it belongs to. */
  speakText?: string;
  speechId?: string;
  speechIndex?: number;
  speechOffset?: number;
  /** The first of the seat's words after a parallel self's block; null when
      what they answer has no words to quote. */
  resumesAsk?: string | null;
  own?: boolean;
  className?: string;
  sourceId?: string;
  liveId?: string;
  /** Tells a nested list's rows from those of the feed around it. */
  prefix?: string;
}

function Body({ row, opened, held, continues, whole, wholeMs, speakText, speechId, resumesAsk }: RowProps) {
  if (row.kind === "block") return <BlockRows block={row} opened={opened} held={held} />;
  const { item } = row;
  switch (item.kind) {
    case "answer": return <AnswerRow item={wholeMs !== undefined && wholeMs !== item.turnMs ? { ...item, turnMs: wholeMs } : item} speakText={speakText} speechId={speechId} continues={continues} whole={whole} resumesAsk={resumesAsk} />;
    case "visual": return <VisualRow item={item} />;
    case "thought": return <ThoughtRow item={item} />;
    case "message": return <MessageRow item={item} />;
    case "call": return <AloneCall call={item} open={opened.has(detailKey(item))} />;
    case "notice": return <NoticeRow item={item} />;
    case "pictures": return <PicturesRow item={item} />;
    case "card": return <CardRow item={item} />;
    case "unknown": return <UnknownRow item={item} />;
    /* The surface draws its own places. */
    case "place": return null;
  }
}

export const TimelineRow = memo(function TimelineRow(props: RowProps) {
  const { row, own, className, sourceId, liveId, prefix = "" } = props;
  const item = row.kind === "item" ? row.item : null;
  const calls = row.kind === "block" ? row.calls : item?.kind === "call" ? [item] : null;
  const anchor = calls ? calls.find((call) => call.anchorKey)?.anchorKey : item!.anchorKey;
  return (
    <div
      data-feed-key={prefix + (anchor ?? row.key)}
      data-row-key={prefix + row.key}
      data-feed-kind={row.kind === "block" ? "block" : item!.kind === "message" && item!.from === "person" ? "user" : item!.kind}
      data-feed-tool-sources={calls?.some((call) => call.line !== null) ? calls.flatMap((call) => call.line ?? []).join(" ") : undefined}
      data-next={props.next}
      data-own-message={own ? "" : undefined}
      data-live-turn={item?.kind === "answer" && liveId !== undefined ? "" : undefined}
      data-live-turn-item-id={item?.kind === "answer" ? liveId : undefined}
      data-tts-answer-index={props.speechIndex}
      data-tts-answer-id={props.speechId}
      data-tts-offset={props.speechOffset}
      data-feed-source-id={sourceId}
      className={className}
    >
      <GalleryOwnerProvider value={item && recordOf(item)}><Body {...props} /></GalleryOwnerProvider>
    </div>
  );
});
