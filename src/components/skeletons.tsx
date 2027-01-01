"use client";

import { readPlace, writePlace } from "./mobile/phoneKanbanPlace";
import type { FirstPhoneCards } from "./mobile/firstPhoneCards";
import type { FirstBox } from "./mobile/firstPhoneCardRows";
import { TASK_COLOR_HEX } from "./tasks/taskColorHex";
import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import { useLocale, type MessageKey } from "@/lib/i18n";

import { CatalogFailureNotice } from "./CatalogFailureNotice";
import { TimelineBox } from "./feed/timeline/surface";
import { kanbanColumnTracks, kanbanLayoutModeBeside, type KanbanLayoutMode } from "./kanban/kanbanLayout";
import { useKanbanSeat } from "./kanban/kanbanSeatStore";

/*
 * Loading placeholders in the shape of what replaces them (#2071,
 * docs/design/skeletons-and-transitions.md D3).
 *
 * Each one borrows its geometry from the component it stands in for, so the
 * swap to content is a same-place replacement with no fade and no jump: the
 * phone rows are `MobileBoard`'s cards, the desktop board is the kanban's own
 * `.kb` frame with its real column heads, the feed is bottom-anchored like
 * `LogFeed`. Section and column labels are the real, translated ones; only
 * the text that is not known yet is a bar.
 *
 * Only the bars move: a slow opacity pulse that starts after 400 ms, so a load
 * that lands sooner never pulses, and that stops under reduced motion.
 */

export const SKELETON_BAR = "skeleton-pulse rounded-[4px] bg-sunken motion-reduce:animate-none";

/** Title and meta widths, varied by row so a column of placeholders does not
    read as one repeated bar. Percentages of the row's text column. */
const TITLE_WIDTHS = [68, 58, 72, 62, 66, 60, 70, 64];
const META_WIDTHS = [42, 38, 46, 40, 44, 39, 45, 41];

/** Where the seat's «skip to the board» lands while the board loads. */
export const LOADING_BOARD_ID = "loading-board";

function Bar({ width, height, className = "" }: { width: string; height: number; className?: string }) {
  return <span aria-hidden className={`block shrink-0 ${SKELETON_BAR} ${className}`} style={{ width, height }} />;
}

function Status({ label, className, style, children, testId }: { label: string; className: string; style?: CSSProperties; children: React.ReactNode; testId: string }) {
  return (
    <div role="status" aria-busy="true" aria-live="polite" data-skeleton={testId} className={className} style={style}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

/** One placeholder row of the sidebar's project list: flat, 28 px, a dot and a name (`navigation/ProjectRow.tsx`). */
export function SkeletonRailRow({ index }: { index: number }) {
  return (
    <div aria-hidden data-skeleton-row="" className="flex h-7 w-full shrink-0 items-center gap-2 pl-[13px] pr-1">
      <span className="h-2 w-2 shrink-0 rounded-full bg-sunken" />
      <Bar width={`${TITLE_WIDTHS[index % TITLE_WIDTHS.length]! - 14}%`} height={12} />
    </div>
  );
}

/** One placeholder row of the phone board (`MobileBoard`'s CARD at min-h-14). */
export function SkeletonRow({ index, quiet = false }: { index: number; quiet?: boolean }) {
  return (
    <div
      aria-hidden
      data-skeleton-row=""
      className={`flex w-full items-center gap-2.5 rounded-[12px] min-h-14 py-2 pl-3 pr-2.5 ${quiet ? "bg-quiet ring-1 ring-inset ring-border" : "bg-card shadow-1"}`}
    >
      <span className="h-2 w-2 shrink-0 rounded-full bg-sunken" />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Bar width={`${TITLE_WIDTHS[index % TITLE_WIDTHS.length]}%`} height={12} />
        <Bar width={`${META_WIDTHS[index % META_WIDTHS.length]}%`} height={10} />
      </span>
    </div>
  );
}

/** The phone board's section header (`MobileBoard`'s Section). */
function SkeletonSection({ label, id }: { label: string; id: string }) {
  return (
    <div data-skeleton-section={id} className="flex min-h-[34px] items-center gap-1.5 px-3 pt-1.5 text-label font-semibold text-secondary">
      {label}
    </div>
  );
}

/** The seat card's placeholder: the 56 px card with its round mark. */
function SkeletonSeat() {
  return (
    <div className="px-3" aria-hidden>
      <div data-skeleton-seat="" className="flex min-h-14 items-center gap-3 rounded-[12px] bg-card px-3 py-2 shadow-1">
        <span className="h-8 w-8 shrink-0 rounded-full bg-sunken" />
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Bar width="42%" height={12} />
          <Bar width="58%" height={10} />
        </span>
      </div>
    </div>
  );
}

export type BoardRowsVariant = "board" | "list" | "rail";

/**
 * Rows in the shape of the phone board and every list that uses its cards:
 * - `board`: the Orchestrator section with a seat placeholder, then Working,
 *   exactly where `MobileBoard` draws them;
 * - `list`: quiet rows only (the conversation list, the focus view's leaf,
 *   the project sheet);
 * - `rail`: the flat rows of the sidebar's project list.
 * The column runs to the bottom of its box; what does not fit is clipped.
 */
export function BoardRowsSkeleton({ variant = "board", rows = 10, className = "" }: { variant?: BoardRowsVariant; rows?: number; className?: string }) {
  const { t } = useLocale();
  const list = Array.from({ length: rows }, (_, index) => (
    variant === "rail" ? <SkeletonRailRow key={index} index={index} /> : <SkeletonRow key={index} index={index} quiet={variant === "list"} />
  ));
  return (
    <Status
      testId={`rows-${variant}`}
      label={t(variant === "board" ? "dash.loadingBoard" : "common.loadingCap")}
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${variant === "board" ? "pb-3" : variant === "rail" ? "" : "gap-1.5 px-3 py-2"} ${className}`}
    >
      {variant === "board" ? (
        <>
          <SkeletonSection label={t("mobile2.board.orchestrator")} id="orchestrator" />
          <SkeletonSeat />
          <SkeletonSection label={t("mobile2.board.working")} id="working" />
          <div className="flex flex-col gap-1.5 px-3">{list}</div>
        </>
      ) : list}
    </Status>
  );
}

const KANBAN_COLUMNS = ["inbox", "assigned", "blocked", "done"] as const;
const COLUMN_LABEL: Record<(typeof KANBAN_COLUMNS)[number], MessageKey> = {
  inbox: "kanban.status.inbox",
  assigned: "kanban.status.assigned",
  blocked: "kanban.status.blocked",
  done: "kanban.status.done",
};
/** Card placeholders per column: two waiting, one assigned, none elsewhere. */
const COLUMN_CARDS: Record<(typeof KANBAN_COLUMNS)[number], number> = { inbox: 2, assigned: 1, blocked: 0, done: 0 };

/** Pill widths of a skeleton card's stage chain, in px, varied by card. */
const PILL_WIDTHS = [[88, 66], [76, 72], [44, 82, 72], [], [68, 74]] as const;

/** One placeholder card of the phone's columns (`MobileKanban`'s card): two
    title bars, a row of stage-pill shapes with the link bar at the right, or
    the agents line on a card that has no pipeline. */
export function PhoneCardSkeleton({ index }: { index: number }) {
  const pills = PILL_WIDTHS[index % PILL_WIDTHS.length]!;
  const oneLine = index % 3 === 1;
  return (
    <div aria-hidden data-skeleton-card="" className="flex min-h-14 flex-col gap-2 rounded-[12px] bg-card px-3 py-2.5 shadow-1">
      <Bar width={`${TITLE_WIDTHS[index % TITLE_WIDTHS.length] + 22}%`} height={12} />
      {oneLine ? null : <Bar width={`${META_WIDTHS[index % META_WIDTHS.length] + 12}%`} height={12} />}
      {pills.length ? (
        <span className="flex items-center gap-2.5">
          {pills.map((width, pill) => <Bar key={pill} width={`${width}px`} height={22} className="rounded-full" />)}
          <span className="flex-1" />
          <Bar width="38px" height={10} />
        </span>
      ) : <Bar width="36%" height={10} />}
    </div>
  );
}

/**
 * The phone's columns with nothing cached (#2072 slice 4, phone-kanban §3.9):
 * the orchestrator card's placeholder where the card will be, the tab strip
 * with its real labels, Assigned selected as the board opens, and dimmed
 * count placeholders, then cards in the card's own anatomy.
 */
export const FirstCardsContext = createContext<FirstPhoneCards | null>(null);

/** A card's rows before the card is drawn: its own classes, its words as bars. */
function FirstBoxes({ boxes }: { boxes: readonly FirstBox[] }) {
  return boxes.map((box, index) => (
    <span key={index} aria-hidden className={`${box.c ?? ""}${box.w ? " inline-block flex-none rounded-[4px] bg-sunken" : ""}`} style={box.w ? { width: box.w, height: box.h } : undefined} {...box.d}>
      {box.t !== undefined ? <span className={`${SKELETON_BAR} text-transparent [box-decoration-break:clone] select-none`}>{box.t}</span> : box.b ? <FirstBoxes boxes={box.b} /> : null}
    </span>
  ));
}

/** The card the phone draws first. Its title is a link at once, so nothing
    under a finger may move when `MobileKanban` draws the same card over it:
    the face, the icon's place, the badges and every row keep their size. */
function FirstCard({ card }: { card: FirstPhoneCards["cards"][number] }) {
  const colour = card.color ? { boxShadow: `inset 3px 0 0 ${TASK_COLOR_HEX[card.color]}, var(--shadow-1)` } : undefined;
  const face = (
    <a data-phone-card={card.key} data-first-link="" href={card.href} className={card.face} style={card.frame === null ? colour : undefined}>
      {card.projectName ? <span className="-mb-0.5 min-w-0 truncate text-label font-semibold leading-tight text-muted">{card.projectName}</span> : null}
      <span className="flex min-w-0 items-start gap-2">
        {card.icon ? <span aria-hidden data-first-icon="" className="mt-[calc((1.25em-16px)/2)] h-4 w-4 shrink-0 rounded-[4px] bg-sunken text-body" /> : null}
        <span data-phone-card-title="" className="min-w-0 flex-1 line-clamp-2 text-body font-semibold leading-[1.25] text-primary [overflow-wrap:anywhere]">{card.title}</span>
        <FirstBoxes boxes={card.badges} />
      </span>
      <FirstBoxes boxes={card.rows} />
    </a>
  );
  return (
    <>
      {card.heading ? <div className="flex min-h-[34px] shrink-0 items-center px-1 pt-1.5 text-label font-semibold text-secondary">{card.heading}</div> : null}
      <div className="shrink-0">
        {card.frame === null ? face : (
          <div className={card.frame} style={colour}>
            {card.dismiss ? <div className="flex w-full min-w-0 items-stretch">{face}<span aria-hidden className="h-11 w-11 shrink-0" /></div> : face}
            <FirstBoxes boxes={card.foot} />
          </div>
        )}
      </div>
    </>
  );
}

export function PhoneKanbanSkeleton({ project, seat = true, active = "assigned", className = "" }: { project?: string; seat?: boolean; active?: (typeof KANBAN_COLUMNS)[number]; className?: string }) {
  const { t } = useLocale();
  const first = useContext(FirstCardsContext);
  const cards = first && first.project === project ? first : null;
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!element || !cards) return;
    const { project, status } = cards;
    element.scrollTop = readPlace(project).offsets[status] ?? 0;
    const remember = () => writePlace(project, { offsets: { [status]: element.scrollTop } });
    element.addEventListener("scroll", remember);
    return () => {
      element.removeEventListener("scroll", remember);
      // A replacement may commit before the browser delivers its scroll event.
      remember();
    };
  }, [cards]);
  if (cards) active = cards.status;
  return (
    <Status testId="phone-kanban" label={t("dash.loadingBoard")} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${className}`}>
      {seat ? <div className="shrink-0 pb-1 pt-1.5"><SkeletonSeat /></div> : null}
      <div aria-hidden data-skeleton-tabs="" className="grid shrink-0 grid-cols-4 gap-1 border-b border-border px-1.5 pt-1">
        {KANBAN_COLUMNS.map((status) => (
          <span key={status} className={`relative flex min-h-11 min-w-0 flex-col items-center justify-center gap-1 rounded-t-[10px] px-1 pb-2 pt-1.5 ${status === active ? "bg-card" : ""}`}>
            <span className={`whitespace-nowrap text-ui font-semibold leading-none ${status === active ? "text-primary" : "text-secondary"}`}>{t(COLUMN_LABEL[status])}</span>
            <Bar width="22px" height={8} className="rounded-full" />
            {status === active ? <span className="absolute inset-x-[20%] bottom-0 h-0.5 rounded-full bg-accent" /> : null}
          </span>
        ))}
      </div>
      <div ref={list} data-first-list={cards ? "" : undefined} className="flex min-h-0 flex-col gap-2 overflow-y-auto px-3 pb-3 pt-2">
        {cards ? cards.cards.map((card) => <FirstCard key={card.key} card={card} />)
          : Array.from({ length: 6 }, (_, index) => <PhoneCardSkeleton key={index} index={index} />)}
      </div>
    </Status>
  );
}

function KanbanCardSkeleton({ index }: { index: number }) {
  return (
    <div aria-hidden data-skeleton-card="" className="mx-3 mb-2 flex flex-col gap-2 rounded-[10px] border border-border bg-card p-3 shadow-1">
      <Bar width={`${TITLE_WIDTHS[index % TITLE_WIDTHS.length]}%`} height={12} />
      <Bar width={`${META_WIDTHS[index % META_WIDTHS.length]}%`} height={10} />
    </div>
  );
}

/**
 * The columns of a loading kanban, inside the board frame: the navigation
 * strip the scroll and tab modes draw, then the four wells with their real
 * heads. The kanban's own loading branch and `KanbanSkeleton` both draw this.
 */
export function KanbanColumnsSkeleton({ mode, style, status = true }: { mode: KanbanLayoutMode; style?: CSSProperties; status?: boolean }) {
  const { t } = useLocale();
  return (
    <div
      className="scroll-wrap"
      data-board-wrap={mode}
      data-kanban-columns-skeleton=""
      {...(status ? { role: "status", "aria-busy": true, "aria-live": "polite" as const } : {})}
    >
      {status ? <span className="sr-only">{t("kanban.loading")}</span> : null}
      {mode === "scroll" || mode === "tabs" ? (
        <div className={`tabs-nav${mode === "scroll" ? " jump" : ""}`} aria-hidden>
          {KANBAN_COLUMNS.map((status) => (
            /* The strip's own buttons, inert: `.tabs-nav button` sizes them. */
            <button key={status} type="button" tabIndex={-1} aria-selected={mode === "tabs" ? status === "assigned" : undefined}>{t(COLUMN_LABEL[status])}</button>
          ))}
        </div>
      ) : null}
      <div className={`board${mode === "tabs" ? " tabs" : mode === "scroll" ? " scroll" : mode === "narrow" ? " narrow" : ""}`} data-mode={mode} style={style}>
        {KANBAN_COLUMNS.map((status, column) => (
          /* The tab face opens on Assigned, as the board does. */
          <section key={status} className={`column${mode === "tabs" && status === "assigned" ? " active" : ""}`} data-status={status}>
            <div className="col-head"><h2>{t(COLUMN_LABEL[status])}</h2></div>
            {Array.from({ length: COLUMN_CARDS[status] }, (_, index) => <KanbanCardSkeleton key={index} index={column * 2 + index} />)}
          </section>
        ))}
      </div>
    </div>
  );
}

/**
 * The desktop board while it loads: the kanban's own `.kb` frame, so the seat
 * sits where the seat will be (at this browser's height, fold state and
 * placement), the columns take the tracks `kanbanColumnTracks` gives the real
 * board at this width, and the heads carry their real names. The bar above is
 * the dashboard's own and is not drawn here. The Overview has a shape of its own
 * (`navigation/OverviewSkeleton.tsx`).
 *
 * `seat` is the project's real orchestrator, which opens without the board, in
 * the place the placeholder keeps for it. `failures` puts the catalog notice
 * where the columns would be.
 */
export function KanbanSkeleton({ project = null, seat: liveSeat = null, failures = 0 }: { project?: string | null; seat?: React.ReactNode; failures?: number }) {
  const { t } = useLocale();
  const seat = useKanbanSeat(project ?? "");
  const withSeat = project !== null;
  const side = withSeat && seat.placement === "side";
  const rootRef = useRef<HTMLDivElement>(null);
  /* The real board picks its mode from its measured width; so does this one,
     before the first paint. */
  const [mode, setMode] = useState<KanbanLayoutMode>("wide");
  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const measure = () => setMode(kanbanLayoutModeBeside(node.getBoundingClientRect().width, side ? seat.width : 0));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [side, seat.width]);
  const tracks = kanbanColumnTracks(mode, { wide: null, reading: new Set() });
  const seatStyle = side
    ? (seat.collapsed ? undefined : ({ "--seat-w": `${seat.width}px` } as CSSProperties))
    : seat.height !== null && !seat.collapsed ? ({ "--seat-h": `${seat.height}px` } as CSSProperties) : undefined;
  const seatView = liveSeat ?? (withSeat ? (
    <section aria-hidden data-skeleton-seat="" className={`seat${side ? " side" : ""}${seat.collapsed ? " folded" : ""}`} style={seatStyle}>
      <div className="seat-head">
        <span className="h-6 w-6 shrink-0 rounded-full bg-sunken" />
        <span className="text-[13px] font-semibold text-primary">{t("orchPanel.title")}</span>
        <Bar width="96px" height={10} />
      </div>
    </section>
  ) : null);
  return (
    <div ref={rootRef} className="kb" data-kanban-skeleton="" data-mode={mode}>
      <div className={`kb-body${side ? " seat-side" : ""}`}>
        {side ? seatView : null}
        <div className="kb-page">
          {side ? null : seatView}
          <div className="board-frame" id={liveSeat ? LOADING_BOARD_ID : undefined} tabIndex={-1}>
            {failures > 0 ? <CatalogFailureNotice failures={failures} className="mt-[12vh]" /> : (
              <Status testId="kanban" label={t("dash.loadingBoard")} className="contents">
                <KanbanColumnsSkeleton mode={mode} style={tracks ? (tracks as CSSProperties) : undefined} status={false} />
              </Status>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * A conversation feed with nothing cached yet, bottom-anchored like the feed
 * and drawn on its line (timeline.css): from the bottom up, an answer of three
 * lines beside its picture, the operator's own message as the full-width block,
 * and one more answer. The bar and the composer around it are the real ones.
 */
export function FeedSkeleton({ className = "", latestOnly = false }: { className?: string; latestOnly?: boolean }) {
  const { t } = useLocale();
  const answer = (key: string, widths: string[]) => (
    <div key={key} aria-hidden data-skeleton-answer="" className="tl-point">
      <span className="tl-node"><span className={`h-5 w-5 !rounded-full ${SKELETON_BAR}`} /></span>
      <div className="tl-body flex flex-col gap-2 pb-3 pt-2.5">
        {widths.map((width, index) => <Bar key={index} width={width} height={11} />)}
      </div>
    </div>
  );
  return (
    <Status testId="feed" label={t("common.loadingCap")} className={`flex min-h-0 flex-1 flex-col justify-end overflow-hidden pb-4 pt-6 ${className}`}>
      <TimelineBox>
        {/* A conversation that is only now starting has no earlier history: just where the first answer will be. */}
        {latestOnly ? null : answer("earlier", ["92%", "84%", "48%"])}
        {latestOnly ? null : (
          <div aria-hidden className="tl-own-root">
            <div data-skeleton-bubble="" className="tl-own flex flex-col gap-2 !py-3 !pr-3">
              <Bar width="90%" height={11} />
              <Bar width="60%" height={11} />
            </div>
          </div>
        )}
        {answer("latest", ["100%", "100%", "60%"])}
      </TimelineBox>
    </Status>
  );
}

/** Account rows while the accounts load: a name and a meter per row. */
export function AccountRowsSkeleton({ rows = 2, className = "" }: { rows?: number; className?: string }) {
  const { t } = useLocale();
  return (
    <Status testId="accounts" label={t("common.loadingCap")} className={`flex flex-col gap-1.5 ${className}`}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} aria-hidden data-skeleton-account="" className="flex min-h-11 items-center gap-3 rounded-[8px] px-2">
          <Bar width={index % 2 ? "24%" : "30%"} height={11} />
          <span className="flex-1" />
          <Bar width="36%" height={6} />
        </div>
      ))}
    </Status>
  );
}

/** The title bar's bars sit on the header, not on a card, so they take the
    raised surface: on the canvas the sunken one all but disappears. */
export const TITLE_SKELETON_BAR = "skeleton-pulse rounded-[4px] bg-raised motion-reduce:animate-none";

/** The title bar's placeholder while a project's name is not known yet: a
    96 × 12 px bar where the name will be, never the canonical key. */
export function TitleSkeleton() {
  return <span aria-hidden data-title-skeleton="" className={`inline-block h-3 w-24 shrink-0 align-middle ${TITLE_SKELETON_BAR}`} />;
}
