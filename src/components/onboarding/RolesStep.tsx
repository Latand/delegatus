"use client";

import { AlertTriangle, ChevronDown, ChevronRight, ChevronUp } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { replaceRoleCatalog } from "@/components/DraftAgentPane";
import { EngineMark } from "@/components/EngineMark";
import { PersistentNote } from "@/components/PersistentOption";
import { effortToken } from "@/components/reasoningTier";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { RoleConfig, RoleEngine } from "@/lib/roles/types";

import { AntigravityConfirm, roleWriteRefusal } from "./AntigravityConfirm";
import {
  antigravityMoves, configOf, ENGINE_NAME, engineAbsent, engineNames, handOffMoveReceipt, MAPPING_GROUPS, MAPPING_SELECT, modelLabel, moveOf, patchBody, rowId, rowLabel, ruledRuntime, runtimeControls, sameRuntime, shippedOf,
  type EngineStatus, type MappingCatalogItem, type MoveReceipt, type RoleMove, type RowKey,
} from "./AgentMappingTable";

/**
 * The guide's Roles step (docs/design/onboarding-v2.md §5 and §8.3, the compact
 * table): who does what, already fitted to the accounts that are signed in.
 * One dense row per role, its name and the three controls of the mapping's own
 * table (engine, model, effort) on one line. The six roles a person meets
 * first stand in the list; a role's variants and the rarely used roles wait
 * under "More". Nothing is written while the step is read or a row is
 * changed: Continue writes the rows the accounts moved and the rows the
 * person changed, in one `PUT /api/roles`, and hands the table that opens
 * later from the menu its receipt line with Undo.
 *
 * In a narrow column (a phone, a window beside the step list) a row is two
 * lines, its name and its runtime, and one row at a time opens for its three
 * controls: a touch screen draws every field at 16 px and 44 px tall, so
 * nineteen rows drawn open would leave four to a screen.
 */

/** What the person set by hand in this opening of the guide, by row: a runtime, or "reset" for a row sent back to what the accounts give it. */
export type RoleEdits = Readonly<Record<string, RoleConfig | "reset">>;

/**
 * What the Roles step keeps for as long as the guide is open, so Back and
 * Continue find it again: the person's own picks, and what each row was before
 * the step first wrote it, which is what Undo restores.
 */
export type RolesSession = { edits: RoleEdits; before: Readonly<Record<string, RoleConfig>> };
export const EMPTY_ROLES_SESSION: RolesSession = { edits: {}, before: {} };

const ENGINE_ORDER: readonly RoleEngine[] = ["claude", "codex", "antigravity"];

export type RoleRowView = {
  row: RowKey;
  id: string;
  /** The row as the install holds it, and as it ships. */
  stored: RoleConfig;
  shipped: RoleConfig | null;
  /** What the step shows, and what Continue writes when it differs from `stored`. */
  config: RoleConfig;
  /** The accounts moved the row off this engine. */
  movedFrom: RoleEngine | null;
  /** The row differs from what the accounts give it: a person's pick, now or earlier. */
  changed: boolean;
  /** The row's engine has no signed-in account. */
  needs: RoleEngine | null;
};

export type RolesView = {
  /** Every row, in the mapping's order. */
  rows: RoleRowView[];
  /** The rows the step lists at once: each role's own row, the rarely used roles aside. */
  main: RoleRowView[];
  /** The rows under "More": the variants of a role and the rarely used roles. */
  more: RoleRowView[];
  /** The engines with a signed-in account, in the rule's order. */
  signedIn: RoleEngine[];
  /** The engines whose sign-in is not known: nothing about them is claimed, and their rows stay. */
  unknown: RoleEngine[];
};

/**
 * Every row of the mapping as the step shows it: the stored row, fitted to the
 * accounts by the rule of section 5, under the person's own picks. A row reads
 * "moved" while it stands where the accounts put it, before and after Continue
 * has written it, so the step says the same thing when it is opened again.
 */
export function rolesView(roles: readonly MappingCatalogItem[], statuses: Record<RoleEngine, Pick<EngineStatus, "connected" | "unknown">>, edits: RoleEdits = {}): RolesView {
  const signedIn = ENGINE_ORDER.filter((engine) => statuses[engine].connected);
  const unknown = ENGINE_ORDER.filter((engine) => statuses[engine].unknown);
  const any = signedIn.length > 0;
  const view = (row: RowKey): RoleRowView | null => {
    const stored = configOf(roles, row);
    if (!stored) return null;
    const shipped = shippedOf(roles, row);
    const id = rowId(row);
    const edit = edits[id];
    /* With nothing signed in the rule has nowhere to move a row: the step shows the mapping as it is. */
    const rule = (config: RoleConfig) => (any ? ruledRuntime(row, config, shipped, statuses).config : config);
    /* Where the accounts put the shipped row, with the memory cap this install gave it: the rule carries a cap on every move. */
    const given = rule(stored.agentMemoryMaxBytes != null ? { ...(shipped ?? stored), agentMemoryMaxBytes: stored.agentMemoryMaxBytes } : shipped ?? stored);
    const base = edit === "reset" ? shipped ?? stored : stored;
    const config = edit && edit !== "reset" ? edit : rule(base);
    const picked = Boolean(edit && edit !== "reset");
    const movedFrom = !picked && !sameRuntime(config, base) ? base.engine
      : shipped && config.engine !== shipped.engine && sameRuntime(config, given) ? shipped.engine
      : null;
    return {
      row, id, stored, shipped, config, movedFrom,
      changed: movedFrom === null && shipped !== null && !sameRuntime(config, shipped),
      needs: any && engineAbsent(statuses[config.engine]) ? config.engine : null,
    };
  };
  const listed = MAPPING_GROUPS.flatMap((group) => group.rows.flatMap((row) => { const entry = view(row); return entry ? [{ entry, main: group.id !== "rare" && !row.variant }] : []; }));
  return {
    rows: listed.map((item) => item.entry),
    main: listed.filter((item) => item.main).map((item) => item.entry),
    more: listed.filter((item) => !item.main).map((item) => item.entry),
    signedIn,
    unknown,
  };
}

/** What Continue writes: every row the step shows otherwise than the install holds it, and what Undo writes back. */
export function rolesWrite(view: RolesView): { changes: RoleMove[]; undo: RoleMove[] } {
  const written = view.rows.filter((entry) => !sameRuntime(entry.config, entry.stored)).map((entry) => moveOf(entry.row, entry.stored, entry.config, entry.shipped));
  return { changes: written.map((entry) => entry.change), undo: written.map((entry) => entry.undo) };
}

/**
 * The receipt for everything this opening of the guide wrote, across any
 * number of presses on Continue: the rows that now differ from what they were
 * before the first write, each with what it was. Null when nothing differs.
 */
export function rolesReceipt(roles: readonly MappingCatalogItem[], before: Readonly<Record<string, RoleConfig>>): MoveReceipt | null {
  const rows = MAPPING_GROUPS.flatMap((group) => group.rows).flatMap((row) => {
    const was = before[rowId(row)];
    const now = configOf(roles, row);
    return was && now && !sameRuntime(was, now) ? [{ row, was, now }] : [];
  });
  if (!rows.length) return null;
  return {
    count: rows.length,
    engines: ENGINE_ORDER.filter((engine) => rows.some((entry) => entry.now.engine === engine)),
    undo: rows.map((entry) => moveOf(entry.row, entry.was, entry.now, shippedOf(roles, entry.row)).undo),
    rows: rows.map((entry) => ({ id: rowId(entry.row), from: entry.was.engine, to: entry.now })),
  };
}

/** The step's first paragraph: who is signed in, what that moved, and which roles still wait for an engine. */
export function rolesLead(view: RolesView, t: TFunction): string {
  /* With no engine signed in and a read that failed, nothing is known to be signed out: the step says so and keeps the roles. */
  if (!view.signedIn.length) return t(view.unknown.length ? "onboarding.roles.lead.unknown" : "onboarding.roles.lead.none");
  const sentences = [t("onboarding.roles.lead.signedIn", { count: view.signedIn.length, engines: engineNames(view.signedIn, t) })];
  const moved = view.rows.filter((entry) => entry.movedFrom !== null);
  const waiting = view.rows.filter((entry) => entry.needs !== null);
  if (moved.length) {
    const targets = ENGINE_ORDER.filter((engine) => moved.some((entry) => entry.config.engine === engine));
    sentences.push(t("onboarding.roles.lead.moved", { count: moved.length, engines: engineNames(targets, t) }));
  } else if (!waiting.length) {
    sentences.push(t(view.rows.some((entry) => entry.changed) ? "onboarding.roles.lead.kept" : "onboarding.roles.lead.usual"));
  }
  for (const engine of ENGINE_ORDER) {
    const rows = waiting.filter((entry) => entry.needs === engine);
    if (!rows.length) continue;
    sentences.push(rows.length > 3
      ? t("onboarding.roles.lead.needsMany", { count: rows.length, engine: ENGINE_NAME[engine] })
      : t("onboarding.roles.lead.needs", { engine: ENGINE_NAME[engine], roles: rows.map((entry) => rowLabel(entry.row, t)).join(", ") }));
  }
  return sentences.join(" ");
}

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const BUTTON = `inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-[8px] border border-border bg-card px-3.5 text-ui font-semibold text-primary hover:bg-sunken max-sm:h-11 ${FOCUS}`;
const TEXT_ACTION = `inline-flex shrink-0 items-center justify-center rounded-[6px] font-semibold text-accent hover:underline max-sm:min-h-11 max-sm:min-w-11 ${FOCUS}`;

/* The columns of the table, shared by the head and every row: the name takes what is left, the engine segments are
   three 28 px marks in their frame, the model select gives up to 34 px of its 184 where the window is narrow, and
   the effort select holds its longest word. */
const TABLE_GRID = "grid grid-cols-[minmax(7.5rem,1fr)_90px_minmax(150px,184px)_96px] gap-x-2";
/* The tracks' smallest sum with their gaps and the row's inset (120 + 90 + 150 + 96, 24 and 24): the guide's column
   is 514 px in the narrowest window that draws it beside the step list in full. Under this width (a phone, and a
   window that keeps the step list beside a 300 px column) a row is its name and runtime, opened one at a time. */
const TABLE_FROM = 504;
/* A row's first line is as high as its tallest control, the engine segments: the name stands in the middle of it,
   and what the row says about itself takes the lines under the name without moving the controls off the name's line. */
const TABLE_LINE = "min-h-[34px]";

/** "GPT-6.1-Sol · high" behind its engine's mark: a runtime as the model select names it. */
function Runtime({ config }: { config: RoleConfig }) {
  return (
    <span data-roles-runtime="" className="inline-flex items-center gap-1 whitespace-nowrap text-ui text-primary">
      <EngineMark engine={config.engine} size={12} />
      <span><span data-roles-runtime-model="">{modelLabel(config)}</span> · {effortToken(config.effort)}{config.serviceTier ? ` · ${config.serviceTier}` : ""}</span>
    </span>
  );
}

/** What a row says about itself beside its name: what it waits for, that it was changed by hand, or where the accounts moved it from. */
function rowNote(entry: RoleRowView, t: TFunction): { text: string; warn: boolean } | null {
  if (entry.needs) return { text: t("onboarding.roles.needs", { engine: ENGINE_NAME[entry.needs] }), warn: true };
  if (entry.changed) return { text: t("onboarding.agents.stateChanged"), warn: false };
  if (entry.movedFrom) return { text: t("onboarding.roles.movedFrom", { engine: ENGINE_NAME[entry.movedFrom] }), warn: false };
  return null;
}

function Note({ entry }: { entry: RoleRowView }) {
  const { t } = useLocale();
  const note = rowNote(entry, t);
  if (!note) return null;
  return (
    <span data-roles-row-note={entry.needs ? "needs" : entry.changed ? "changed" : "moved"} className={`inline-flex items-center gap-1 ${note.warn ? "font-semibold text-warning" : "text-secondary"}`}>
      {note.warn ? <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden /> : null}
      {note.text}
    </span>
  );
}

type RowProps = { entry: RoleRowView; statuses: Record<RoleEngine, EngineStatus>; onChange: (config: RoleConfig | "reset") => void };

/** A row of the table: its name with what it says about itself, and the three controls, each in its column. */
function TableRow({ entry, statuses, onChange }: RowProps) {
  const { t } = useLocale();
  const label = rowLabel(entry.row, t);
  const { engineControl, modelSelect, effortSelect } = runtimeControls({ row: entry.row, config: entry.config, label, statuses, compact: true, t, onChange });
  return (
    <li data-roles-row={entry.id} data-roles-row-engine={entry.config.engine} className={`${TABLE_GRID} min-w-0 items-start px-3 py-[3px]`}>
      {/* The note stands beside the name where the column has room for both, and under it where it has not; Reset
          follows it as a word of its own, so no line starts with a separator. */}
      <span className={`flex ${TABLE_LINE} min-w-0 flex-wrap content-center items-baseline gap-x-2`}>
        <span data-roles-row-name="" className="min-w-0 text-ui font-semibold text-primary">{label}</span>
        {entry.needs || entry.changed || entry.movedFrom ? <span className="text-label"><Note entry={entry} /></span> : null}
        {entry.changed ? <button type="button" data-roles-reset={entry.id} onClick={() => onChange("reset")} className={`${TEXT_ACTION} text-label`}>{t("onboarding.agents.reset")}</button> : null}
      </span>
      <span className={`flex ${TABLE_LINE} min-w-0 items-center`}>{engineControl}</span>
      <span className={`flex ${TABLE_LINE} min-w-0 items-center`}>{modelSelect}</span>
      <span className={`flex ${TABLE_LINE} min-w-0 items-center`}>{effortSelect}</span>
      <span className="col-span-3 col-start-2"><PersistentNote effort={entry.config.effort} /></span>
    </li>
  );
}

/** A row in a narrow column: its name and runtime, and its controls once it is the one row open. */
function CompactRow({ entry, statuses, onChange, open, onToggle }: RowProps & { open: boolean; onToggle: () => void }) {
  const { t } = useLocale();
  const label = rowLabel(entry.row, t);
  const fields = useId();
  /* An open row's selects carry regular weight: at a touch screen's 16 px a bold select outweighs the 13 px names. */
  const { engineControl, modelSelect, effortSelect } = runtimeControls({ row: entry.row, config: entry.config, label, statuses, compact: true, t, onChange, selectClass: MAPPING_SELECT.replace("font-semibold", "font-normal") });
  const Arrow = open ? ChevronUp : ChevronDown;
  return (
    <li data-roles-row={entry.id} data-roles-row-engine={entry.config.engine} className="flex min-w-0 flex-col px-3">
      <button type="button" data-roles-row-toggle={entry.id} aria-expanded={open} aria-controls={open ? fields : undefined} onClick={onToggle} className={`flex min-h-11 w-full min-w-0 items-center gap-2 rounded-[6px] py-1.5 text-left ${FOCUS}`}>
        <span className="flex min-w-0 flex-1 flex-col">
          <span data-roles-row-name="" className="text-body font-semibold text-primary">{label}</span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-ui">
            <Runtime config={entry.config} />
            {entry.needs || entry.changed || entry.movedFrom ? <><span className="text-secondary" aria-hidden>·</span><Note entry={entry} /></> : null}
          </span>
        </span>
        <Arrow className="h-4 w-4 shrink-0 text-secondary" aria-hidden />
      </button>
      {open ? (
        <div id={fields} data-roles-row-fields="" className="flex min-w-0 flex-col gap-1.5 pb-2">
          {/* The engine on its own line with Reset at the line's end; the model and the effort share the next. */}
          <div className="flex min-w-0 items-center justify-between gap-3 max-sm:[&_[role=radio]]:h-11 max-sm:[&_[role=radio]]:w-11">
            {engineControl}
            {entry.changed ? <button type="button" data-roles-reset={entry.id} onClick={() => onChange("reset")} className={`${TEXT_ACTION} px-1 text-ui`}>{t("onboarding.agents.reset")}</button> : null}
          </div>
          <div className="flex min-w-0 gap-3">
            <span className="min-w-0 flex-[2_1_8rem]">{modelSelect}</span>
            <span className="min-w-0 flex-[1_1_7rem]">{effortSelect}</span>
          </div>
          <PersistentNote effort={entry.config.effort} />
        </div>
      ) : null}
    </li>
  );
}

export function RolesStep({ statuses, settled, phone = false, session, onSession, actionRef, onReady, onSaving }: {
  /** Which engines have a signed-in account, as the Accounts step left them. */
  statuses: Record<RoleEngine, EngineStatus>;
  /** Every account read has answered. Until then the step claims nothing and writes nothing: a rule run on half an answer would move rows off an engine that is signed in. */
  settled: boolean;
  /** A phone: rows are drawn narrow whatever is measured. */
  phone?: boolean;
  /** The person's picks and what the step wrote, kept by the guide while it is open. */
  session: RolesSession;
  onSession: Dispatch<SetStateAction<RolesSession>>;
  /** The step's write, for the footer's Continue: it answers whether the guide may move on. Null while there is nothing the step could write. */
  actionRef: MutableRefObject<(() => Promise<boolean>) | null>;
  /** The step has what Continue needs: the mapping and the accounts have answered, or the mapping could not be read and Continue
      moves on without a write. Until then the footer holds Continue, so a second quick press on the Accounts step's button
      cannot pass this step before it knows what to write. */
  onReady?: (ready: boolean) => void;
  /** A write is out: the footer holds Continue until it answers. */
  onSaving?: (saving: boolean) => void;
}) {
  const { t } = useLocale();
  const [catalog, setCatalog] = useState<{ roles: MappingCatalogItem[]; revision: string | null } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [openRow, setOpenRow] = useState<string | null>(null);
  /* Rows Continue would put on Antigravity wait here for the person's confirmation, which names them. */
  const [confirming, setConfirming] = useState<RowKey[] | null>(null);
  const moreId = useId();

  /* The column's own width decides the layout: the guide gives the step some 670 px in a wide window, 514 px in the
     narrowest one that draws it in full, 300 px in one that keeps the step list beside it, and the sheet's width on
     a phone. Without a ResizeObserver (jsdom) the `phone` flag stands. */
  const [rootNode, setRootNode] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  /* Measured before the first paint, so a narrow column never shows the wide rows for a frame. */
  useLayoutEffect(() => {
    if (!rootNode || typeof ResizeObserver === "undefined") return;
    const measure = () => setWidth(rootNode.clientWidth > 0 ? rootNode.clientWidth : null);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(rootNode);
    return () => observer.disconnect();
  }, [rootNode]);
  const table = !phone && (width === null || width >= TABLE_FROM);
  const compact = !table;

  /* One read of the mapping per mount, and one more per Retry. */
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/roles")
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        return (await response.json()) as { roles?: MappingCatalogItem[]; revision?: unknown };
      })
      .then((body) => {
        if (cancelled) return;
        if (!body.roles) throw new Error("no roles");
        setCatalog({ roles: body.roles, revision: typeof body.revision === "string" ? body.revision : null });
      })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, [attempt]);
  const retry = () => { setLoadFailed(false); setAttempt((count) => count + 1); };

  const view = catalog && settled ? rolesView(catalog.roles, statuses, session.edits) : null;

  const saving = useRef<Promise<boolean> | null>(null);
  const write = async (confirmed = false): Promise<boolean> => {
    if (!catalog || !view) return true;
    const { changes } = rolesWrite(view);
    if (!changes.length) return true;
    const agy = antigravityMoves(catalog.roles, changes);
    if (agy.length && !confirmed) {
      setConfirming(agy);
      return false;
    }
    setConfirming(null);
    setSaveError(null);
    onSaving?.(true);
    try {
      const response = await fetch("/api/roles", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...(catalog.revision ? { expectedRevision: catalog.revision } : {}), overrides: patchBody(changes).overrides, ...(agy.length ? { confirmAntigravity: agy.map(rowId) } : {}) }),
      });
      const body = await response.json().catch(() => null) as { roles?: MappingCatalogItem[]; revision?: unknown; error?: string; code?: string } | null;
      const answered = body?.roles ? { roles: body.roles, revision: typeof body.revision === "string" ? body.revision : null } : null;
      /* The mapping changed under the step (another window, an agent): the server answers its own catalog. The step
         shows it, and the next press writes against it. */
      if (response.status === 409 && answered) {
        setCatalog(answered);
        setSaveError(t("onboarding.roles.changedElsewhere"));
        return false;
      }
      if (!response.ok || !answered) throw new Error(roleWriteRefusal(body, response.status, t));
      /* What each written row was before this guide first wrote it: a second Continue adds its rows and keeps the first's.
         Only that is added to the session: a row the person changed while the write was out keeps their change. */
      const before = { ...Object.fromEntries(view.rows.filter((entry) => !sameRuntime(entry.config, entry.stored)).map((entry) => [entry.id, entry.stored])), ...session.before };
      onSession((held) => ({ ...held, before: { ...before, ...held.before } }));
      setCatalog(answered);
      replaceRoleCatalog(answered.roles);
      handOffMoveReceipt(rolesReceipt(answered.roles, before));
      return true;
    } catch (error) {
      setSaveError(t("onboarding.agents.saveFailed", { reason: error instanceof Error ? error.message : String(error) }));
      return false;
    } finally {
      onSaving?.(false);
    }
  };
  /* The footer's Continue calls the latest closure; a press while a write is out joins that write. */
  const writeRef = useRef(write);
  useLayoutEffect(() => { writeRef.current = write; });
  const ready = view !== null;
  useEffect(() => {
    actionRef.current = ready ? () => (saving.current ??= writeRef.current().finally(() => { saving.current = null; })) : null;
    return () => { actionRef.current = null; };
  }, [actionRef, ready]);
  const answered = ready || loadFailed;
  useEffect(() => {
    onReady?.(answered);
    return () => onReady?.(false);
  }, [onReady, answered]);

  if (loadFailed) {
    return (
      <div data-onboarding-roles="offline" className="flex items-center gap-2 text-body text-secondary">
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-warning" />
        <span className="min-w-0 flex-1">{t("onboarding.offline")}</span>
        <button type="button" onClick={retry} className={BUTTON}>{t("onboarding.retry")}</button>
      </div>
    );
  }
  if (!view) {
    return <div data-onboarding-roles="loading" className="flex flex-col gap-1.5" aria-busy>{[0, 1, 2, 3, 4, 5].map((index) => <div key={index} className="h-9 animate-pulse rounded-[8px] bg-sunken motion-reduce:animate-none" />)}</div>;
  }

  const change = (entry: RoleRowView, next: RoleConfig | "reset") => {
    setSaveError(null);
    setConfirming(null);
    onSession((held) => ({ ...held, edits: { ...held.edits, [entry.id]: next } }));
  };
  const pending = rolesWrite(view).changes.length;
  const any = view.signedIn.length > 0;

  const row = (entry: RoleRowView) => compact
    ? <CompactRow key={entry.id} entry={entry} statuses={statuses} onChange={(next) => change(entry, next)} open={openRow === entry.id} onToggle={() => setOpenRow(openRow === entry.id ? null : entry.id)} />
    : <TableRow key={entry.id} entry={entry} statuses={statuses} onChange={(next) => change(entry, next)} />;
  const movedMore = view.more.filter((entry) => entry.movedFrom !== null).length;
  const Fold = moreOpen ? ChevronDown : ChevronRight;

  return (
    <div ref={setRootNode} data-onboarding-roles={any ? "fitted" : "nothing"} data-roles-layout={compact ? "compact" : "table"} className="flex flex-col gap-3">
      <p data-onboarding-roles-lead="" className="text-body leading-[1.45] text-secondary">{rolesLead(view, t)}</p>
      {confirming ? (
        <AntigravityConfirm
          labels={confirming.map((row) => rowLabel(row, t))}
          onConfirm={() => { void (saving.current ??= writeRef.current(true).finally(() => { saving.current = null; })); }}
          onCancel={() => {
            const named = new Set(confirming.map(rowId));
            setConfirming(null);
            /* Keep as is takes back the picks that asked for Antigravity; the person's other picks stay. */
            onSession((held) => ({ ...held, edits: Object.fromEntries(Object.entries(held.edits).filter(([id, edit]) => !(named.has(id) && edit !== "reset" && edit.engine === "antigravity"))) }));
          }}
        />
      ) : null}
      <div data-roles-list="" className="rounded-[12px] border border-border bg-card">
        {/* The columns say what they hold where the rows keep them. */}
        {table ? (
          <div data-roles-head="" className={`${TABLE_GRID} min-w-0 items-center border-b border-border px-3 py-1.5 text-label font-semibold uppercase tracking-[0.02em] text-muted`}>
            <span className="min-w-0">{t("onboarding.agents.col.role")}</span>
            <span className="min-w-0">{t("onboarding.agents.col.engine")}</span>
            <span className="min-w-0">{t("onboarding.agents.col.model")}</span>
            <span className="min-w-0">{t("onboarding.agents.col.effort")}</span>
          </div>
        ) : null}
        <ul data-roles-rows="main" className="flex flex-col divide-y divide-border">{view.main.map(row)}</ul>
        {/* The variants of a role and the rarely used roles: one line that says how many, how many the accounts moved and how many wait. */}
        <button type="button" data-roles-more-toggle="" aria-expanded={moreOpen} aria-controls={moreOpen ? moreId : undefined} onClick={() => { setMoreOpen(!moreOpen); setOpenRow(null); }} className={`flex min-h-9 w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-t border-border px-3 py-1.5 text-left hover:bg-sunken max-sm:min-h-11 focus-visible:ring-inset ${moreOpen ? "" : "rounded-b-[11px]"} ${FOCUS}`}>
          <span className="flex items-center gap-1">
            <Fold className="h-3.5 w-3.5 shrink-0 text-secondary" aria-hidden />
            <span data-roles-more-name="" className="text-ui font-semibold text-primary">{t("onboarding.roles.more")}</span>
          </span>
          <span data-roles-more-count="" className="text-label text-secondary">{t("onboarding.roles.count", { count: view.more.length })}{movedMore ? ` · ${t("onboarding.roles.movedCount", { count: movedMore })}` : ""}</span>
          {ENGINE_ORDER.map((engine) => {
            const count = view.more.filter((entry) => entry.needs === engine).length;
            return count ? (
              <span key={engine} data-roles-more-needs={engine} className="flex items-center gap-1 text-label font-semibold text-warning">
                <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
                {t("onboarding.roles.needsCount", { count, engine: ENGINE_NAME[engine] })}
              </span>
            ) : null;
          })}
        </button>
        {moreOpen ? <ul id={moreId} data-roles-rows="more" className="flex flex-col divide-y divide-border border-t border-border">{view.more.map(row)}</ul> : null}
      </div>
      {saveError ? <p role="alert" data-onboarding-roles-error="" className="text-ui text-danger">{saveError}</p> : null}
      <p data-onboarding-roles-note="" className="text-label leading-[1.45] text-secondary">{pending ? t("onboarding.roles.noteSaves", { count: pending }) : t("onboarding.roles.noteLater")}</p>
    </div>
  );
}
