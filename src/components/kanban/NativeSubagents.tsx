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

/** What the list may end on while more follows; a heading alone would announce nothing. */
const WHOLE_LINES = ".subagent-row, .pop-row, .pop-sub, .pop-note";

/**
 * The scrolling part of the popover. A list taller than the popover ends on a
 * whole row or line, and the line under it says what follows.
 */
function SubagentsFrame({ anchor, children }: { anchor: HTMLElement; children: ReactNode }) {
  const { t } = useLocale();
  const bodyRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  /** Rows below the edge; zero while only the numbers are, null at the end of the list. */
  const [below, setBelow] = useState<number | null>(null);
  const read = () => {
    const body = bodyRef.current;
    if (!body) return;
    const edge = body.getBoundingClientRect().bottom + 1;
    const ended = body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
    setBelow(ended ? null : [...body.querySelectorAll(".subagent-row")].filter((row) => row.getBoundingClientRect().bottom > edge).length);
  };
  const fit = () => {
    const body = bodyRef.current;
    const more = moreRef.current;
    if (!body || !more) return;
    const scrolled = body.scrollTop;
    more.hidden = true;
    body.style.maxHeight = "";
    if (body.scrollHeight > body.clientHeight + 1) {
      more.hidden = false;
      const top = body.getBoundingClientRect().top - body.scrollTop;
      const ends = [...body.querySelectorAll(WHOLE_LINES)].map((line) => line.getBoundingClientRect().bottom - top);
      const last = Math.max(0, ...ends.filter((end) => end <= body.clientHeight + 0.5));
      if (last) body.style.maxHeight = `${Math.ceil(last)}px`;
      body.scrollTop = scrolled;
    }
    read();
  };
  /* A low window has no side of the icon for the whole popover, which would then cover the icon that closes it:
     it takes the roomier side's height instead. `place` keeps 6 px to the anchor and 8 px to the window. */
  useLayoutEffect(() => {
    const box = anchor.getBoundingClientRect();
    const room = Math.floor(Math.max(box.top, window.innerHeight - box.bottom)) - 14;
    bodyRef.current?.closest<HTMLElement>(".popover")?.style.setProperty("--subagents-room", `${room}px`);
  }, [anchor]);
  /* Before the popover places itself, and again whenever its rows or numbers change. */
  useLayoutEffect(fit);
  useEffect(() => {
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  });
  return (
    <>
      <div ref={bodyRef} className="subagents-body" onScroll={read}>{children}</div>
      {/* For the mouse and the finger; the keyboard walks the rows themselves. */}
      <button
        ref={moreRef}
        type="button"
        className="subagents-more"
        tabIndex={-1}
        data-end={below === null ? "" : undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => bodyRef.current?.scrollBy({ top: bodyRef.current.clientHeight / 2 })}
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
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    event.stopPropagation();
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step && event.key !== "Home" && event.key !== "End") return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(".subagent-row:not(:disabled)")];
    if (!rows.length) return;
    event.preventDefault();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : (at + step! + rows.length) % rows.length;
    rows[next]!.focus();
  };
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
      <div className="subagents-frame" data-native-subagents-popover="" onKeyDown={onKeyDown} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
        <SubagentsFrame anchor={anchor}>
          <div className="head">{t("nativeSubagents.title")} <span className="n">{count}</span></div>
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
