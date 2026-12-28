"use client";

import { readPlace, writePlace } from "./mobile/phoneKanbanPlace";
import type { FirstPhoneCards } from "./mobile/firstPhoneCards";
import type { FirstBox } from "./mobile/firstPhoneCardRows";
import { TASK_COLOR_HEX } from "./tasks/taskColorHex";
import { createContext, useContext, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import { useLocale, type MessageKey } from "@/lib/i18n";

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

/** One placeholder card of the phone's columns (`PhoneCard`): its title and its chain. */
export function PhoneCardSkeleton({ index }: { index: number }) {
  return (
    <div aria-hidden data-skeleton-card="" className="phone-card">
      <Bar width={`${TITLE_WIDTHS[index % TITLE_WIDTHS.length] + 22}%`} height={13} />
      {/* The chain standing up: what is behind, the stage it stands at, what is ahead. */}
      <span className="flex flex-col gap-3.5 pt-1">
        {[24, 34, 28].slice(0, index % 3 === 1 ? 1 : 3).map((width) => (
          <span key={width} className="flex items-center gap-2.5"><Bar width="8px" height={8} className="rounded-full" /><Bar width={`${width}%`} height={10} /></span>
        ))}
      </span>
    </div>
  );
}

/**
 * The phone's columns with nothing cached (#2072 slice 4, phone-kanban §3.9):
 * the orchestrator card's placeholder where the card will be, the tab strip
 * with its real labels, Assigned selected as the board opens, a bar under each
 * column's name, then cards in the card's own anatomy.
 */
export const FirstCardsContext = createContext<FirstPhoneCards | null>(null);

/** A card's rows before the card is drawn: its own classes, its words as bars. */
function FirstBoxes({ boxes }: { boxes: readonly FirstBox[] }) {
  return boxes.map((box, index) => {
    const Tag = box.li ? "li" : box.c === "bc-chain" ? "ol" : "span";
    return <Tag key={index} aria-hidden className={box.c} {...box.d}>
      {box.t ? <span className={`${SKELETON_BAR} text-transparent [box-decoration-break:clone] select-none`}>{box.t}</span> : box.b ? <FirstBoxes boxes={box.b} /> : null}
    </Tag>;
  });
}

function FirstCard({ card }: { card: FirstPhoneCards["cards"][number] }) {
  return (
    <>
      {card.heading ? <div className="flex min-h-[34px] shrink-0 items-center px-1 pt-1.5 text-label font-semibold text-secondary">{card.heading}</div> : null}
      <a data-phone-card={card.key} data-first-link="" href={card.href} className={card.face}>
        {card.color ? <span className="pc-label" style={{ background: TASK_COLOR_HEX[card.color] }} /> : null}
        {card.projectName ? <span className="bc-kicker">{card.projectName}</span> : null}
        <span className="bc-face">
          <span className="bc-title">
            {card.icon ? <span aria-hidden data-first-icon="" className="mt-0.5 h-[14px] w-[14px] shrink-0 rounded bg-sunken" /> : null}
            <span data-phone-card-title="" className="min-w-0 flex-1 line-clamp-4">{card.title}</span>
          </span>
          <span className="bc-state"><FirstBoxes boxes={card.rows} /></span>
        </span>
      </a>
    </>
  );
}

/** The first response reserves exactly the same title, question, age and
    activity boxes as the working phone board, without loading its actions. */
function FirstTracks({ tracks }: { tracks: NonNullable<FirstPhoneCards["tracks"]> }) {
  const { t } = useLocale();
  const section = ({ group, rows, count }: typeof tracks[number]) => rows.length ? (
    <section key={group} className={group === "work" ? "c2-work" : group === "done" ? "c2-done" : undefined}>
      <header className="cb-head"><h2>{t(`tracks.${group}`)}<span>{count}</span></h2></header>
      <ul className={group === "work" || group === "done" ? undefined : "c2-queue"}>
        {rows.map(row => {
          const reason = group === "asks" || group === "stands";
          return <li key={row.key} className={`cb-tile-host ${group === "work" ? "c2-track" : group === "done" ? "c2-finished" : "c2-queued"}`}
            style={{ "--c": TASK_COLOR_HEX[row.color ?? "slate"] } as CSSProperties}
            data-state={group === "asks" ? "ask" : group} data-in={group} data-phone-card={row.key} data-first-link={row.href ? "" : undefined}>
            {row.href && <a className="track-hit" href={row.href} aria-label={row.title} />}
            {group === "work" ? <>
              <div className="c2-label"><h3 data-phone-card-title="">{row.title}</h3><span>{row.doing}</span></div>
              <div className="c2-bar skeleton-pulse" />
            </> : group === "done" ? <><span className="bg-sunken" /><b data-phone-card-title="">{row.title}</b></> : <>
              {reason ? <span className="c2-since"><i className="block h-[26px] w-[26px]" />{row.age && <time>{row.age}</time>}</span>
                : <i className="block h-5 w-5 shrink-0" />}
              <div><h3 data-phone-card-title="">{row.title}</h3>{row.line && <p>{row.line}</p>}</div>
            </>}
          </li>;
        })}
      </ul>
    </section>
  ) : null;
  return <>
    <div className="cb-first">{tracks.slice(0, 2).map(section)}</div>
    <span className="cb-later">{tracks.slice(3, 5).map(({ group, count }) => count ? <span key={group} className="cb-link">{t(`tracks.${group}`)} {count}</span> : null)}</span>
    <div className="c2-center">{tracks.slice(2, 3).map(section)}</div>
    {tracks.slice(3).map(section)}
  </>;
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
  if (cards?.tracks?.some(group => group.rows.length)) return (
    <Status testId="phone-kanban" label={t("dash.loadingBoard")} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${className}`}>
      <div className="cb-page-root" data-device="phone">
        <div className="cb-board c2" data-first-list="" ref={list}><FirstTracks tracks={cards.tracks} /></div>
      </div>
    </Status>
  );
  if (cards) active = cards.status;
  return (
    <Status testId="phone-kanban" label={t("dash.loadingBoard")} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${className}`}>
      {seat ? <div className="shrink-0 pb-1 pt-1.5"><SkeletonSeat /></div> : null}
      <div aria-hidden data-skeleton-tabs="" className="pk-tabs">
        {KANBAN_COLUMNS.map((status) => (
          <span key={status} data-selected={status === active ? "" : undefined}>{t(COLUMN_LABEL[status])}<Bar width="46px" height={3} className="mt-[5px]" /></span>
        ))}
        {seat ? <span>{t("timeline.title")}</span> : null}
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
      {mode === "tabs" ? (
        <div className="tabs-nav" aria-hidden>
          {KANBAN_COLUMNS.map((status) => (
            /* The strip's own buttons, inert: `.tabs-nav button` sizes them. */
            <button key={status} type="button" tabIndex={-1} aria-selected={status === "assigned"}>{t(COLUMN_LABEL[status])}</button>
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
 */
export function KanbanSkeleton({ project = null }: { project?: string | null }) {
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
  const seatView = withSeat ? (
    <section aria-hidden data-skeleton-seat="" className={`seat${side ? " side" : ""}${seat.collapsed ? " folded" : ""}`} style={seatStyle}>
      <div className="seat-head">
        <span className="h-6 w-6 shrink-0 rounded-full bg-sunken" />
        <span className="text-[13px] font-semibold text-primary">{t("orchPanel.title")}</span>
        <Bar width="96px" height={10} />
      </div>
    </section>
  ) : null;
  return (
    <div ref={rootRef} className="kb" data-kanban-skeleton="" data-mode={mode}>
      <Status testId="kanban" label={t("dash.loadingBoard")} className={`kb-body${side ? " seat-side" : ""}`}>
        {side ? seatView : null}
        <div className="kb-page">
          {side ? null : seatView}
          <div className="board-frame">
            <KanbanColumnsSkeleton mode={mode} style={tracks ? (tracks as CSSProperties) : undefined} status={false} />
          </div>
        </div>
      </Status>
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
