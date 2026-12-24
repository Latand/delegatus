"use client";

import { createContext, useContext, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { EngineMark } from "@/components/EngineMark";
import { nativeSubagentFamilies, subagentIsWorking, type NativeSubagentFamily } from "@/components/scheme/subagentBadgeModel";
import { cleanTitle } from "@/components/utils";
import { conversationIdentity } from "@/lib/accounts/identity";
import { modelDisplayName } from "@/lib/agent/models";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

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
              {/* A subagent runs inside its parent's process, so one that is writing works, with a host of its own or not. */}
              <span className="subagent-state">{t(`subagentTray.state.${subagentIsWorking(row.state) ? "running" : row.state}`)}</span>
              {row.model ? <span data-native-subagent-model=""> · {modelDisplayName(row.engine, row.model)}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  ));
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
      <div className="subagents-body" data-native-subagents-popover="" onKeyDown={onKeyDown} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
        <div className="head">{t("nativeSubagents.title")} <span className="n">{count}</span></div>
        <NativeSubagentList
          families={families}
          onOpen={(path) => {
            onClose(false);
            open?.(path, anchor);
          }}
        />
        {children}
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
