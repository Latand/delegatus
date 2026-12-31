"use client";

import { Crown, MoreHorizontal } from "lucide-react";

import { useLocale } from "@/lib/i18n";

import type { ProjectMenuAt } from "../projectActions/ProjectRowMenu";
import { fleetTone, type ProjectFleet } from "./fleet";
import { besideRow, Hint } from "./Hint";
import { StateDot } from "./StateDot";
import { projectStateLine } from "./stateWords";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/* A question to the operator tints its whole row. The tint lies over the row's ground, so a selected or hovered one still
   shows its own. The gold token, because the warning's brown turns to the grey of a selected row when it is this thin. */
const ASKS = "bg-linear-to-r from-crown/20 to-crown/6";
const BESIDE = besideRow("[data-rail-line]");

export interface RowFacts {
  project: string;
  name: string;
  /** Where the project lives, when another one has the same name (#37). */
  place: string | null;
  crowned: boolean;
  fleet: ProjectFleet;
  /** Unix seconds of the latest work in it. */
  latest: number;
}

function RowName({ row, active }: { row: RowFacts; active: boolean }) {
  const { t } = useLocale();
  const tone = fleetTone(row.fleet);
  return (
    /* A long name takes a second line; it is never cut. */
    <span data-rail-name="" className={`min-w-0 text-body leading-[18px] [overflow-wrap:anywhere] ${active ? "font-semibold" : tone === "quiet" || tone === "stopped" ? "text-secondary" : ""}`}>
      {row.name}
      {row.crowned ? <><Crown data-rail-pinned-mark="" className="ml-1.5 inline h-3 w-3 -translate-y-px fill-crown text-crown" aria-hidden /><span className="sr-only">, {t("rail.pinned")}</span></> : null}
      {row.place ? <span data-rail-place="" className={`block text-label font-normal leading-[15px] ${tone === "form" ? "text-secondary" : "text-muted"}`}>{row.place}</span> : null}
    </span>
  );
}

/**
 * One project: a dot, its name and at most one number, the agents working in
 * it. The `⋯` takes the number's place while the pointer or the keyboard is on
 * the row or its menu is open; a right click opens the same menu.
 */
export function ProjectRow({ row, active, now, stop, menuOpen, error, rowRef, triggerRef, onSelect, onMenu, onFocusRow }: {
  row: RowFacts;
  active: boolean;
  now: number;
  /** The row Tab stops on; the arrow keys move between rows. */
  stop: boolean;
  menuOpen: boolean;
  /** A refusal of something its menu started. */
  error: string | null;
  rowRef: (element: HTMLDivElement | null) => void;
  triggerRef: (element: HTMLButtonElement | null) => void;
  onSelect: () => void;
  onMenu: (at: ProjectMenuAt) => void;
  onFocusRow: () => void;
}) {
  const { t } = useLocale();
  const { name, place, fleet } = row;
  const words = projectStateLine(t, fleet, row.latest, now);
  const actions = t("rail.row.actions", { name: place ? `${name}, ${place}` : name });
  const tabIndex = stop ? 0 : -1;
  return (
    <div data-flip-key={row.project} data-snap="" data-counted="" onFocus={onFocusRow}>
      <div
        ref={rowRef}
        data-rail-line=""
        data-rail-row={row.project}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu({ from: "pointer", x: event.clientX });
        }}
        className={`group relative flex min-h-7 w-full items-center gap-2 rounded-control pl-[13px] pr-1 has-[[data-hint]:focus-visible]:bg-canvas ${active || menuOpen ? "bg-canvas" : "hover:bg-canvas"} ${fleet.forms ? ASKS : ""}`}
      >
        <Hint label={name} text={words} place={BESIDE} tabIndex={tabIndex}><StateDot tone={fleetTone(fleet)} /></Hint>
        <button
          type="button"
          data-rail-project={row.project}
          tabIndex={tabIndex}
          aria-current={active ? "page" : undefined}
          aria-label={[name, place, row.crowned ? t("rail.pinned") : null, words].filter(Boolean).join(", ")}
          onClick={onSelect}
          onKeyDown={(event) => {
            /* The keyboard's context-menu keys open the same menu beside the row. */
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
            event.preventDefault();
            onMenu({ from: "keyboard" });
          }}
          className={`flex min-w-0 flex-1 items-center rounded-[6px] py-[3px] text-left ${FOCUS}`}
        >
          <RowName row={row} active={active} />
        </button>
        <span className="relative grid h-6 w-6 shrink-0 place-items-center">
          {fleet.working ? (
            <span data-rail-live="" aria-hidden className={`text-ui tabular-nums text-secondary ${menuOpen ? "opacity-0" : "group-hover:opacity-0 group-has-[:focus-visible]:opacity-0"}`}>{fleet.working}</span>
          ) : null}
          <button
            ref={triggerRef}
            type="button"
            data-rail-row-menu={row.project}
            tabIndex={tabIndex}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={actions}
            onClick={() => onMenu({ from: "trigger" })}
            className={`absolute inset-0 grid place-items-center rounded-[6px] text-muted hover:text-primary ${FOCUS} ${menuOpen ? "text-primary" : "opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100"}`}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </button>
        </span>
      </div>
      {error ? <p role="alert" data-rail-row-error="" className="pb-1 pl-[29px] pr-2 text-label font-semibold text-danger">{error}</p> : null}
    </div>
  );
}

/** A project among the search's results. The field keeps the focus; the arrow keys move the mark, and Enter opens the marked one. */
export function ProjectOption({ id, row, marked, now, optionRef, onPick, onMark }: {
  id: string;
  row: RowFacts;
  marked: boolean;
  now: number;
  optionRef: (element: HTMLDivElement | null) => void;
  onPick: () => void;
  onMark: () => void;
}) {
  const { t } = useLocale();
  return (
    <div
      ref={optionRef}
      id={id}
      role="option"
      aria-selected={marked}
      aria-label={[row.name, row.place, projectStateLine(t, row.fleet, row.latest, now)].filter(Boolean).join(", ")}
      data-snap=""
      data-counted=""
      data-rail-found={row.project}
      /* The press must not take the focus out of the field: an empty field that loses it closes. */
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onMark}
      onClick={onPick}
      className={`flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-control py-[3px] pl-[13px] pr-1 ${marked ? "bg-canvas" : ""}`}
    >
      <StateDot tone={fleetTone(row.fleet)} />
      <span className="flex min-w-0 flex-1"><RowName row={row} active={false} /></span>
      <span className="grid h-6 w-6 shrink-0 place-items-center text-ui tabular-nums text-secondary">{row.fleet.working || null}</span>
    </div>
  );
}
