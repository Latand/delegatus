"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { recordedModelName } from "@/components/activity/tokenParts";
import { EngineMark } from "@/components/EngineMark";
import { nativeSubagentFamilies, subagentIsWorking, type NativeSubagentFamily, type SubagentBadgeState } from "@/components/scheme/subagentBadgeModel";
import { cleanTitle } from "@/components/utils";
import { conversationIdentity } from "@/lib/accounts/identity";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { ChevronDown } from "./kanbanGlyphs";
import { KanbanPopover } from "./kanbanMenus";

/**
 * The subagents an agent started with its engine's own tool, behind the engine
 * icon that already names the agent (docs/design/native-subagents.md).
 *
 * A Codex `spawn_agent` thread and a Claude Task subagent belong to the
 * conversation that started them. They get no card and no button: the engine
 * icon on the task card, in the orchestrator's header and in the conversation
 * window opens this list, and a row opens that subagent's transcript in the
 * board's agent window. An agent without subagents keeps the icon it had.
 */

/** A conversation a surface shows, by whichever of its two names it knows. */
export interface AgentRef {
  conversationId?: string | null;
  path?: string | null;
}

interface NativeSubagents {
  families: ReadonlyMap<string, NativeSubagentFamily>;
  /** The identity behind any transcript of a parent, an earlier generation's included. */
  identities: ReadonlyMap<string, string>;
  open: (path: string, from: HTMLElement | null) => void;
}

const NativeSubagentsContext = createContext<NativeSubagents | null>(null);

export function NativeSubagentsProvider({ files, now, onOpen, children }: {
  files: readonly FileEntry[];
  /** Epoch seconds, on the board's own step. */
  now: number;
  /** Opens a transcript in the board's agent window; `from` takes the keyboard back when it closes. */
  onOpen: (path: string, from: HTMLElement | null) => void;
  children: ReactNode;
}) {
  /* The facts as one string, so a poll that changed no subagent re-renders no icon. */
  const facts = useMemo(() => {
    const families = nativeSubagentFamilies(files, now);
    const identities: [string, string][] = [];
    if (families.size) {
      for (const file of files) {
        const id = conversationIdentity(file);
        if (families.has(id)) identities.push([file.path, id]);
      }
    }
    return JSON.stringify([[...families.values()], identities]);
  }, [files, now]);
  const value = useMemo<NativeSubagents>(() => {
    const [families, identities] = JSON.parse(facts) as [NativeSubagentFamily[], [string, string][]];
    return { families: new Map(families.map((family) => [family.id, family])), identities: new Map(identities), open: onOpen };
  }, [facts, onOpen]);
  return <NativeSubagentsContext.Provider value={value}>{children}</NativeSubagentsContext.Provider>;
}

/** The families of the agents one surface shows, in its own order. */
export function useNativeSubagents(agents: readonly AgentRef[]): readonly NativeSubagentFamily[] {
  const context = useContext(NativeSubagentsContext);
  return useMemo(() => {
    if (!context?.families.size) return [];
    const ids = new Set<string>();
    for (const agent of agents) {
      /* A transcript names its conversation exactly; an id recorded at launch may have been replaced since. */
      const id = (agent.path ? context.identities.get(agent.path) : undefined)
        ?? [agent.conversationId, agent.path].find((key) => key && context.families.has(key));
      if (id) ids.add(id);
    }
    return [...ids].map((id) => context.families.get(id)!);
  }, [context, agents]);
}

const countOf = (families: readonly NativeSubagentFamily[]) => families.reduce((sum, family) => sum + family.subagents.length, 0);

/** The engines with a subagent at work: their icon carries the working dot. */
export function workingSubagentEngines(families: readonly NativeSubagentFamily[]): ReadonlySet<string> {
  return new Set(families.filter((family) => family.subagents.some((row) => subagentIsWorking(row.state))).map((family) => family.engine));
}

/** «3 subagents, 1 working»: what a tooltip and a screen reader get for the icon. */
export function nativeSubagentsLabel(t: TFunction, families: readonly NativeSubagentFamily[]): string {
  const working = families.reduce((sum, family) => sum + family.subagents.filter((row) => subagentIsWorking(row.state)).length, 0);
  const label = t("subagentTray.label", { count: countOf(families) });
  return working ? `${label}, ${t("bands.working", { count: working })}` : label;
}

/** A subagent runs inside its parent's process, so one that is writing works, with a host of its own or not. An ended one
    is "done", the word its own window's header says. */
function stateWord(t: TFunction, state: SubagentBadgeState): string {
  if (subagentIsWorking(state)) return t("subagentTray.state.running");
  return state === "closed" ? t("kanban.memberState.done") : t(`subagentTray.state.${state}`);
}

/** The rows, under their agent's name when a card holds more than one with subagents. */
export function NativeSubagentList({ families, onOpen }: {
  families: readonly NativeSubagentFamily[];
  onOpen: (path: string) => void;
}) {
  const { t } = useLocale();
  return families.map((family) => (
    <div key={family.id} role="group" data-native-subagents-of={family.id} aria-label={cleanTitle(family.title ?? "", 90) || t("kanban.untitledConversation")}>
      {families.length > 1 ? (
        <div className="subagents-parent">
          <EngineMark engine={family.engine} size={12} />
          <span>{cleanTitle(family.title ?? "", 90) || t("kanban.untitledConversation")}</span>
        </div>
      ) : null}
      {family.subagents.map((row) => {
        const name = cleanTitle(row.title, 90) || t("kanban.untitledConversation");
        return (
          <button
            key={row.id}
            type="button"
            className="subagent-row"
            data-native-subagent={row.id}
            data-state={row.state}
            /* An unavailable one has no transcript to open. */
            disabled={row.state === "dead"}
            title={row.state === "dead" ? name : t("subagentTray.open", { name })}
            onClick={() => onOpen(row.path)}
          >
            <i aria-hidden />
            <span className="subagent-name">{name}</span>
            <span className="subagent-meta">
              <span className="subagent-state">{stateWord(t, row.state)}</span>
              {row.model ? <span data-native-subagent-model=""> · {recordedModelName(row.model, row.engine, t)}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  ));
}

/** What the open list never parts: a row with the agent's name above it, an engine's tokens with their models. */
interface ListUnit {
  /** Where a page that starts here is scrolled to. */
  first: HTMLElement;
  last: HTMLElement;
  top: number;
  /** Its last line's lower edge. */
  end: number;
  /** The room it still needs above the footer: a row brings its own, a line of numbers has none. */
  tail: number;
}

/** A row's own padding, which a line of numbers gets too. */
const LINE_TAIL = 6;

/** The list cut into units, measured from the start of its content. An engine's block higher than `room` is cut into its lines. */
function listUnits(body: HTMLElement, room: number): ListUnit[] {
  const from = body.getBoundingClientRect().top - body.scrollTop;
  const units: ListUnit[] = [];
  let lead: HTMLElement | null = null;
  const add = (first: HTMLElement, last: HTMLElement, tail: number) => {
    const start = lead ?? first;
    lead = null;
    units.push({ first: start, last, top: start.getBoundingClientRect().top - from, end: last.getBoundingClientRect().bottom - from, tail });
  };
  for (const part of body.querySelectorAll<HTMLElement>(".subagents-parent, .subagent-row, .pop-title, .pop-block, .pop-note")) {
    if (part.matches(".subagents-parent, .pop-title")) lead = part;
    else if (part.matches(".subagent-row")) add(part, part, 0);
    else if (part.matches(".pop-block") && part.getBoundingClientRect().height + LINE_TAIL > room) {
      const [amount, ...models] = [...part.children] as HTMLElement[];
      add(amount!, models.shift() ?? amount!, LINE_TAIL);
      for (const line of models) add(line, line, LINE_TAIL);
    } else add(part, part, LINE_TAIL);
  }
  return units;
}

/** The list as it is paged: one height for as long as it is open, and the unit its last page starts with. */
interface ListPages { units: ListUnit[]; height: number; last: number; footer: number }

/** The last unit that is whole on a page starting with `start`. */
const lastShown = ({ units, height }: Pick<ListPages, "units" | "height">, start: number) => {
  let shown = start;
  while (shown + 1 < units.length && units[shown + 1]!.end + units[shown + 1]!.tail - units[start]!.top <= height + 0.5) shown += 1;
  return shown;
};

/**
 * The scrolling part of the popover. A list taller than the popover is read in
 * pages: each starts and ends on a whole unit, by the line under the list, the
 * keyboard, the wheel or a finger alike. The line under it says what follows
 * and grows into the room a page leaves, so it stays right under the text and
 * the popover keeps its size.
 */
function SubagentsFrame({ anchor, children }: { anchor: HTMLElement; children: ReactNode }) {
  const { t } = useLocale();
  const bodyRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  /** Null while the whole list fits. */
  const pages = useRef<ListPages | null>(null);
  const start = useRef(0);
  /** Rows below the edge; zero while only the numbers are, null at the end of the list. */
  const [below, setBelow] = useState<number | null>(null);
  const read = () => {
    const body = bodyRef.current;
    if (!body) return;
    const edge = body.getBoundingClientRect().bottom + 1;
    const ended = body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
    setBelow(ended ? null : [...body.querySelectorAll(".subagent-row")].filter((row) => row.getBoundingClientRect().bottom > edge).length);
  };
  /** Show the page that starts with this unit, or the last page when that comes first. */
  const turnTo = (unit: number) => {
    const body = bodyRef.current;
    const more = moreRef.current;
    const list = pages.current;
    if (!body || !more || !list) return;
    const at = Math.max(0, Math.min(unit, list.last));
    const shown = list.units[lastShown(list, at)]!;
    const { top } = list.units[at]!;
    /* The whole height first: a shorter one changes how far the list can scroll. */
    body.style.maxHeight = `${list.height}px`;
    if (Math.abs(body.scrollTop - top) > 0.5) body.scrollTop = top;
    const height = at === list.last ? list.height : Math.min(list.height, Math.ceil(shown.end - top));
    const tail = at === list.last ? 0 : Math.min(shown.tail, list.height - height);
    body.style.maxHeight = `${height}px`;
    more.style.marginTop = `${tail}px`;
    more.style.minHeight = `${list.footer + list.height - height - tail}px`;
    start.current = at;
    read();
  };
  /** The page nearest to where the list was scrolled. */
  const settle = () => {
    const at = bodyRef.current?.scrollTop ?? 0;
    const units = pages.current?.units ?? [];
    turnTo(units.reduce((best, unit, index) => (Math.abs(unit.top - at) < Math.abs(units[best]!.top - at) ? index : best), 0));
  };
  /** Bring a focused row onto the page, moving no further than it takes. */
  const reveal = (row: Element | null) => {
    const list = pages.current;
    const unit = list && row ? list.units.findIndex(({ last }) => last === row) : -1;
    if (!list || unit < 0) return;
    const at = start.current;
    if (unit < at) turnTo(unit);
    else if (unit <= lastShown(list, at)) turnTo(at);
    else turnTo(list.units.findIndex((_, from) => lastShown(list, from) >= unit));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step && event.key !== "Home" && event.key !== "End") return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(".subagent-row:not(:disabled)")];
    if (!rows.length) return;
    event.preventDefault();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : (at + step! + rows.length) % rows.length;
    rows[next]!.focus({ preventScroll: true });
    /* The row may have had the focus already, on a page scrolled away since. */
    reveal(rows[next]!);
  };
  const fit = () => {
    const body = bodyRef.current;
    const more = moreRef.current;
    if (!body || !more) return;
    const scrolled = body.scrollTop;
    for (const unit of pages.current?.units ?? []) unit.first.style.scrollSnapAlign = "";
    pages.current = null;
    more.hidden = true;
    body.style.maxHeight = body.style.paddingBottom = more.style.marginTop = more.style.minHeight = "";
    if (body.scrollHeight <= body.clientHeight + 1) { read(); return; }
    more.hidden = false;
    const room = body.clientHeight;
    const units = listUnits(body, room);
    if (!units.length) { read(); return; }
    const opening = units[lastShown({ units, height: room - units[0]!.top }, 0)]!;
    const height = Math.min(room, Math.ceil(opening.end + opening.tail));
    const list: ListPages = { units, height, last: units.length - 1, footer: more.offsetHeight };
    list.last = units.findIndex((_, from) => lastShown(list, from) === units.length - 1);
    /* Room under the last line, so that the last page starts on a whole unit too. */
    body.style.paddingBottom = "0px";
    body.style.paddingBottom = `${Math.max(0, units[list.last]!.top + height - body.scrollHeight)}px`;
    for (const unit of units) unit.first.style.scrollSnapAlign = "start";
    pages.current = list;
    body.style.maxHeight = `${height}px`;
    body.scrollTop = scrolled;
    settle();
  };
  /* A low window has no side of the icon for the whole popover, which would then cover the icon that closes it:
     it takes the roomier side's height instead. `place` keeps 6 px to the anchor and 8 px to the window. */
  useLayoutEffect(() => {
    const box = anchor.getBoundingClientRect();
    const room = Math.floor(Math.max(box.top, window.innerHeight - box.bottom)) - 14;
    bodyRef.current?.closest<HTMLElement>(".popover")?.style.setProperty("--subagents-room", `${room}px`);
  }, [anchor]);
  /* Before the popover places itself, and again when its rows or numbers change; never for its own count of what is
     below, which changes while the list scrolls. */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(fit, [anchor, children, t]);
  useEffect(() => {
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  });
  return (
    <>
      <div ref={bodyRef} className="subagents-body" onScroll={read} onScrollEnd={settle} onKeyDown={onKeyDown} onFocus={(event) => reveal(event.target.closest(".subagent-row"))}>{children}</div>
      {/* For the mouse and the finger; the keyboard walks the rows themselves. */}
      <button
        ref={moreRef}
        type="button"
        className="subagents-more"
        tabIndex={-1}
        data-end={below === null ? "" : undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { if (pages.current) turnTo(lastShown(pages.current, start.current) + 1); }}
      >
        <ChevronDown />
        <span>{below ? t("nativeSubagents.more", { count: below }) : t("nativeSubagents.moreUsage")}</span>
      </button>
    </>
  );
}

/** The list in the board's popover, beside the icon that opened it. `children` follow the rows. */
export function NativeSubagentsPopover({ anchor, families, onClose, children }: {
  anchor: HTMLElement;
  families: readonly NativeSubagentFamily[];
  onClose: (refocus: boolean) => void;
  children?: ReactNode;
}) {
  const { t } = useLocale();
  const open = useContext(NativeSubagentsContext)?.open;
  /* Portalled to the board root: a seat and a reader are size containers, which
     would position a fixed popover inside them. */
  const host = anchor.closest<HTMLElement>(".kb");
  if (!host) return null;
  const count = countOf(families);
  return createPortal(
    <KanbanPopover
      anchor={anchor}
      within={anchor.closest<HTMLElement>(".seat, [data-kanban-reader]")}
      label={t("nativeSubagents.title")}
      onClose={onClose}
      className="subagents-pop"
      initialFocus=".subagent-row:not(:disabled)"
      reflow={String(count)}
      holdsFocus
    >
      {/* A portal's events still reach the card that opened it, which would drag or fold under them. */}
      <div className="subagents-frame" data-native-subagents-popover="" onKeyDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
        <div className="head">{t("nativeSubagents.title")} <span className="n">{count}</span></div>
        <SubagentsFrame anchor={anchor}>
          <NativeSubagentList
            families={families}
            onOpen={(path) => {
              onClose(false);
              open?.(path, anchor);
            }}
          />
          {children}
        </SubagentsFrame>
      </div>
    </KanbanPopover>,
    host,
  );
}

/**
 * An engine mark that opens its agent's subagents. With none, or outside a
 * board, it is `children` alone: the mark stays the plain sign it was.
 */
export function NativeSubagentsTrigger({ agent, name, children }: {
  agent: FileEntry | null;
  /** The engine's own word, which the button keeps saying. */
  name: string;
  children: ReactNode;
}) {
  const { t } = useLocale();
  const agents = useMemo<AgentRef[]>(() => (agent ? [{ conversationId: agent.conversationId, path: agent.path }] : []), [agent]);
  const families = useNativeSubagents(agents);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!families.length) return children;
  const label = nativeSubagentsLabel(t, families);
  return (
    <>
      <button
        type="button"
        className="subagents-trigger"
        data-native-subagents={countOf(families)}
        data-working={workingSubagentEngines(families).size ? "" : undefined}
        aria-label={`${name}. ${label}`}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        onClick={(event) => {
          const target = event.currentTarget;
          setAnchor((open) => (open ? null : target));
        }}
      >
        {children}
      </button>
      {anchor ? (
        <NativeSubagentsPopover
          anchor={anchor}
          families={families}
          onClose={(refocus) => {
            setAnchor(null);
            if (refocus && anchor.isConnected) anchor.focus();
          }}
        />
      ) : null}
    </>
  );
}
