"use client";

import { useSeatLocale } from "@/hooks/useSeatLocale";
import { ArrowUpRight, Check, ChevronRight, LoaderCircle, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";

import { effortTierLabel } from "@/components/builderCopy";
import { EngineMark } from "@/components/EngineMark";
import { engineWord } from "@/components/kanban/identityMarks";
import { ModelMark } from "@/components/kanban/StageGlyph";
import { Select } from "@/components/ui/Select";
import { requestAccountPanel } from "@/lib/accounts/openPanel";
import type { CurationAnswer } from "@/lib/memory/curation/answer";
import type { BoardMaintenanceAnswer } from "@/lib/boardMaintenance/answer";
import { useLocale, type MessageKey } from "@/lib/i18n";
import { SEAT_NOTE_REMOVAL_STALE, hasUnknownAuthor, isSeatNote, operatorFieldText, previewSeatTickInstructions, seatTickInstructionLines, type SeatNoteRemoval, type SeatTickInstructionEdit, type SeatTickInstructionLine } from "@/lib/monitor/seatTickInstructions";
import { noteWrittenByOperator, SEAT_TICK_NOTE_REMOVAL_STALE, seatTickNoteConclusions, seatTickNoteLines, type SeatTickNoteLine } from "@/lib/monitor/seatTickNote";
import type { SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";

import { autonomyActive, type AutonomySetting } from "@/lib/monitor/autonomy";
import { TurboCaption, TurboDialog, TurboStatus, TurboSwitch, TurboSwitchDetails, useTurboControl, type TurboControl } from "./SeatTickTurbo";
const AUTONOMY_HOURS = [8, 12, 24, Infinity];
type AutonomyView = { state: "off" | "timed" | "unlimited"; until: string | null; startedAt: string | null; episode: AutonomySetting | null };
function autonomyView(record: SeatTickSettingsAnswer | null): AutonomyView {
  const episode = record?.autonomy?.episode ?? null;
  return { state: !autonomyActive(episode, Date.now()) ? "off" : episode?.until ? "timed" : "unlimited", until: episode?.until ?? null, startedAt: episode?.startedAt ?? null, episode };
}
import { hasOrders, maintenanceReading, seatTickAge, seatTickLocalTime, seatTickReading, seatTickRootRows, type MaintenanceReading, type SeatTickPage, type SeatTickPageKey, type SeatTickReading, type SeatTickRootRow, type StatusSegment } from "./seatTickView";
import { AntigravityConfirm } from "../onboarding/AntigravityConfirm";
import { SeatTickOrders } from "./SeatTickOrders";
import { offeredModels, runtimeForEngine, runtimeForModel, useMaintainerRole, type MaintainerRoleRead, type MaintainerRuntime } from "./useMaintainerRole";
import type { SeatTickChange, SeatTickSettingsRead } from "./useSeatTickSettings";

/*
 * What is inside the seat tick popover and inside the seat tick sheet — the
 * same content in the same order on both surfaces (#1681), because the desktop
 * and the phone are showing one record and there is no second thing to say
 * about it on a smaller screen (docs/design/seat-ticker-menu/build-brief.md):
 *
 *   - the ROOT is a list, one row per section — status, full autonomy, turbo,
 *     wakes, the operator's orders in force, board maintenance, the
 *     role-memory curator, auto-rotation, releases and details — each with its
 *     current value on one short line and no control inside it
 *     (`seatTickRootRows`);
 *   - each row opens that section's PAGE, with «← Back» at its top: the
 *     section's switch on an «Enable» row, then only the fields and facts
 *     that matter for the draft in hand. Details is the one page an id, a
 *     path or journal text may appear on;
 *   - one Save for all of it, on every page, shown only while something
 *     changed; a row whose section holds an unsaved edit carries a mark.
 *
 * Which page is shown is the host's (`useSeatTickPage`), beside its draft, so
 * moving between pages never loses an edit and every opening starts at root.
 *
 * Two things differ by surface and nothing else does. Control sizing: the
 * phone gives every hit target 44 px (mobile v2 §5), which the incumbent row
 * on the desktop cannot spend. And WHERE Save and «← Back» go: the popover
 * keeps them in sticky bands at its bottom and top, the sheet parks Save in
 * its footer at the thumb and «← Back» in its pinned row — which is why the
 * draft lives in `useSeatTickDraft`, above both, rather than inside this
 * component where a footer could not reach it.
 *
 * Nothing here validates. Every rule about what a tick setting may be lives in
 * `applySeatTickSettingsChange`, and its refusal is shown verbatim next to
 * Save — a copy of the rule in this file is exactly how the two would drift.
 */

/** The expiries offered, in minutes. `""` is the setting that stands until
    someone changes it; `keep` appears only while the record already carries
    one, and sends nothing. */
const UNTIL_CHOICES = [
  { value: "", key: "seatTick.untilStands" },
  { value: "60", key: "seatTick.until1h" },
  { value: "240", key: "seatTick.until4h" },
  { value: "1440", key: "seatTick.until24h" },
  { value: "10080", key: "seatTick.until7d" },
] as const;

export interface SeatTickDraft {
  enabled: boolean;
  /** Minutes as typed. Empty means the default interval. */
  interval: string;
  until: string;
  /** The operator's lines, together with the older lines no author was
      recorded for: both are the operator's to edit. */
  reason: string;
  /** Seat notes the operator removed, applied by Save. */
  removedNotes: SeatNoteRemoval[];
  /** Orders the operator struck out, by id, applied by Save. */
  struckOrders: string[];
}

/** The draft's removals located in the stored lines as they now stand: a note
    keeps its removal when an earlier line moved it, and a note no longer
    stored is no removal at all. */
function removalsIn(lines: SeatTickInstructionLine[], removed: SeatNoteRemoval[]): SeatNoteRemoval[] {
  const taken = new Set<number>();
  return removed.flatMap(note => {
    const matches = (index: number) => {
      const line = lines[index];
      return !!line && isSeatNote(line) && !taken.has(index) && line.text === note.text && line.at === note.at;
    };
    const index = matches(note.index) ? note.index : lines.findIndex((_, at) => matches(at));
    if (index < 0) return [];
    taken.add(index);
    return [{ index, text: note.text, at: note.at }];
  });
}

/** What Save would ask of the instructions. The counter previews exactly this
    edit through the server's own helper. */
function instructionEditOf(draft: SeatTickDraft, record: SeatTickSettingsAnswer | null): SeatTickInstructionEdit & { removeSeatNotes?: SeatNoteRemoval[] } {
  const edit: SeatTickInstructionEdit & { removeSeatNotes?: SeatNoteRemoval[] } = {};
  const lines = record ? seatTickInstructionLines(record.settings) : [];
  if (draft.reason.trim() !== (record ? operatorFieldText(record.settings) : "").trim()) {
    edit.text = draft.reason.trim() || null;
    /* The field holds the lines with no known author, so the save replaces
       them along with the operator's own. */
    if (lines.some(hasUnknownAuthor)) edit.claimUnknown = true;
  }
  const removals = removalsIn(lines, draft.removedNotes);
  if (removals.length) edit.removeSeatNotes = removals;
  return edit;
}

/** Only the counter's preview: new lines are never stored from it. */
const PREVIEW_AUTHOR = { kind: "gateway", conversationId: null, project: null, seatEpoch: null } as const;

function draftOf(record: SeatTickSettingsAnswer | null): SeatTickDraft {
  const settings = record?.settings;
  return {
    enabled: settings ? settings.enabled : true,
    interval: settings == null || settings.wakeIntervalMinutes === null ? "" : String(settings.wakeIntervalMinutes),
    until: settings?.until ? "keep" : "",
    reason: settings ? operatorFieldText(settings) : "",
    removedNotes: [],
    struckOrders: [],
  };
}

/** The record the draft was adopted from. A new one means the record moved —
    a save landed, or another caller changed this project's tick — and the
    fields follow it. An optimistic overlay is NOT one of these, so a refused
    save rolls the display back without emptying the field being corrected.

    `updatedAt` is left out on purpose: the server moves it on EVERY write to
    the project's settings, a maintenance-only one included, so keeping it here
    would snap the tick's unsaved fields back to the stored values whenever a
    maintenance save settles. Every field a tick save can change is already
    in the signature (an expiry that is set again carries a new `until`). */
function signatureOf(record: SeatTickSettingsAnswer | null): string {
  const settings = record?.settings;
  if (!settings) return "";
  return [record?.project, settings.enabled, settings.wakeIntervalMinutes, operatorFieldText(settings), settings.until].join("");
}

/** Only what CHANGED, so a save touches the fields the operator touched and
    the module's «a change needs at least one field» stays meaningful. */
function changeOf(draft: SeatTickDraft, record: SeatTickSettingsAnswer | null): SeatTickChange {
  const current = draftOf(record);
  const change: SeatTickChange = {};
  if (draft.enabled !== current.enabled) change.enabled = draft.enabled;
  if (draft.interval.trim() !== current.interval) {
    const raw = draft.interval.trim();
    const parsed = Number(raw);
    /* Empty is the DEFAULT interval, which the module spells `null`.
       Everything else is handed over for the module to judge — and a
       non-finite entry («abc», «1e400») is handed over AS TYPED rather than as
       `Number(raw)`: NaN and Infinity both serialise to JSON `null`, which the
       module reads as «restore the default», so coercing here would silently
       discard the operator's interval instead of showing them the refusal that
       names it. */
    change.wakeIntervalMinutes = raw === "" ? null : Number.isFinite(parsed) ? parsed : raw;
  }
  const instructions = instructionEditOf(draft, record);
  if (instructions.text !== undefined) change.reason = instructions.text;
  if (instructions.claimUnknown) change.clearUnknownInstructions = true;
  if (instructions.removeSeatNotes) change.removeSeatNotes = instructions.removeSeatNotes;
  /* An order that ended meanwhile is no longer the draft's to strike. */
  const struck = draft.struckOrders.filter(id => record?.orders?.items?.some(order => order.id === id));
  if (struck.length) change.strikeOrders = struck;
  if (draft.until !== current.until) change.untilMinutes = draft.until === "" ? null : Number(draft.until);
  return change;
}

/** The maintenance timer's fields as the operator has them in hand. The
    interval is the stored number as typed, so «3» is on screen when nothing was
    ever set — the default is the value, not a placeholder to read around. */
export interface MaintenanceDraft {
  enabled: boolean;
  hours: string;
}

function maintenanceDraftOf(maintenance: BoardMaintenanceAnswer | undefined): MaintenanceDraft {
  return { enabled: maintenance?.enabled ?? false, hours: String(maintenance?.intervalHours ?? 3) };
}

/** Moves when the stored timer does. `updatedAt` moves on every write, so a
    save the server clamped to the value already stored still resets the field
    to what the record holds. */
function maintenanceSignatureOf(record: SeatTickSettingsAnswer | null): string {
  const m = record?.maintenance;
  return m ? [record?.project, m.enabled, m.intervalHours, m.updatedAt].join("") : "";
}

function maintenanceChangeOf(draft: MaintenanceDraft, maintenance: Pick<BoardMaintenanceAnswer, "enabled" | "intervalHours"> | undefined): NonNullable<SeatTickChange["maintenance"]> {
  const change: NonNullable<SeatTickChange["maintenance"]> = {};
  if (!maintenance) return change;
  const current = { enabled: maintenance.enabled, hours: String(maintenance.intervalHours) };
  if (draft.enabled !== current.enabled) change.enabled = draft.enabled;
  if (draft.hours.trim() !== current.hours) {
    const raw = draft.hours.trim();
    const parsed = Number(raw);
    /* As for the tick's interval: empty is the default (`null`), a number goes
       as a number, and anything else goes AS TYPED so the server names it
       rather than a coerced NaN serialising to `null` and quietly restoring
       the default. The server clamps 1..168 and says so; no copy of that rule
       is kept here. */
    change.intervalHours = raw === "" ? null : Number.isFinite(parsed) ? parsed : raw;
  }
  return change;
}

export interface AutoRotateDraft { enabled: boolean; percent: string; hours: string }
function autoRotateDraftOf(record: SeatTickSettingsAnswer | null): AutoRotateDraft {
  return { enabled: record?.autoRotate?.enabled ?? false, percent: String(record?.autoRotate?.thresholdPercent ?? 50),
    hours: String(record?.autoRotate?.maxAgeHours ?? record?.autoRotate?.defaultAgeHours ?? 6) };
}
function autoRotateSignatureOf(record: SeatTickSettingsAnswer | null): string {
  const a = record?.autoRotate;
  return a ? [record?.project, a.enabled, a.thresholdPercent, a.maxAgeHours, a.updatedAt].join("") : "";
}
function autoRotateChangeOf(draft: AutoRotateDraft, record: SeatTickSettingsAnswer | null): NonNullable<SeatTickChange["autoRotate"]> {
  const current = autoRotateDraftOf(record);
  const change: NonNullable<SeatTickChange["autoRotate"]> = {};
  if (draft.enabled !== current.enabled) change.enabled = draft.enabled;
  if (draft.percent.trim() !== current.percent) {
    const raw = draft.percent.trim();
    const parsed = Number(raw);
    change.thresholdPercent = raw === "" ? null : Number.isFinite(parsed) ? parsed : raw;
  }
  if (draft.hours.trim() !== current.hours) {
    const raw = draft.hours.trim();
    const parsed = Number(raw);
    change.maxAgeHours = raw === "" ? null : Number.isFinite(parsed) ? parsed : raw;
  }
  return change;
}

interface ReleaseDraft { enabled: boolean; ask: boolean; changes: string; hours: string; clearHold: boolean }
function releaseDraftOf(record: SeatTickSettingsAnswer | null): ReleaseDraft {
  return { enabled: record?.release?.enabled ?? false, ask: record?.release?.askBeforePublish ?? true,
    changes: String(record?.release?.minChanges ?? 30), hours: String(record?.release?.minGapHours ?? 12), clearHold: false };
}
function releaseChangeOf(draft: ReleaseDraft, record: SeatTickSettingsAnswer | null): NonNullable<SeatTickChange["release"]> {
  const current = releaseDraftOf(record); const change: NonNullable<SeatTickChange["release"]> = {};
  if (draft.enabled !== current.enabled) change.enabled = draft.enabled;
  if (draft.ask !== current.ask) change.askBeforePublish = draft.ask;
  const number = (value: string) => !value.trim() ? null : Number.isFinite(Number(value)) ? Number(value) : value;
  if (draft.changes !== current.changes) change.minChanges = number(draft.changes);
  if (draft.hours !== current.hours) change.minGapHours = number(draft.hours);
  if (draft.clearHold) change.hold = null;
  return change;
}

/** (docs/design/full-autonomy-mode.md §2.3): the «Повна автономія»
    draft. `hours` is a value of the «Тривалість» select: `keep` the stored
    end, a number of hours from now, or `unlimited`. */
export interface AutonomyDraft { enabled: boolean; hours: string }
function autonomyDraftOf(stored: AutonomyView): AutonomyDraft {
  return stored.state === "off" ? { enabled: false, hours: "8" } : { enabled: true, hours: "keep" };
}

const sameRuntime = (left: MaintainerRuntime, right: MaintainerRuntime) =>
  left.engine === right.engine && left.model === right.model && left.effort === right.effort;

export interface SeatTickDraftState {
  release: ReleaseDraft;
  setRelease: Dispatch<SetStateAction<ReleaseDraft>>;
  draft: SeatTickDraft;
  setDraft: Dispatch<SetStateAction<SeatTickDraft>>;
  autoRotate: AutoRotateDraft;
  setAutoRotate: Dispatch<SetStateAction<AutoRotateDraft>>;
  autonomy: AutonomyDraft;
  setAutonomy: Dispatch<SetStateAction<AutonomyDraft>>;
  storedAutonomy: AutonomyView;
  curation: MaintenanceDraft;
  setCuration: Dispatch<SetStateAction<MaintenanceDraft>>;
  maintenance: MaintenanceDraft;
  setMaintenance: Dispatch<SetStateAction<MaintenanceDraft>>;
  /** The maintainer's runtime as drafted: the stored one until the operator
      picks another. Null until the agent mapping has been read. */
  runtime: MaintainerRuntime | null;
  setRuntime: (runtime: MaintainerRuntime) => void;
  maintainer: MaintainerRoleRead;
  /** A refusal of the maintainer's runtime write, shown beside the picker. */
  runtimeError: string | null;
  /** The drafted runtime moves the maintainer onto Antigravity (Gemini): nothing
      is written until the operator confirms the move by name (`confirmAntigravity`)
      or keeps the stored one. */
  antigravityPending: boolean;
  confirmAntigravity: () => void;
  keepStoredRuntime: () => void;
  /** The tick and maintenance changes: one request. */
  change: SeatTickChange;
  /** Anything in the panel differs from what is stored. */
  dirty: boolean;
  /** The sections whose drafts differ from the record: their root rows carry
      the unsaved mark. Turbo saves at once and is never one of them. */
  dirtySections: ReadonlySet<SeatTickPageKey>;
  saving: boolean;
  /** One Save for the panel. The tick settings and the agent mapping are two
      stores and so two writes; each lands or is refused on its own, a write
      that lands leaves the draft, and one that does not keeps it. */
  save: () => Promise<void>;
}

/**
 * The panel's drafts, bound to the STORED records (the issue: «a form bound to
 * the stored record, never to the echo of a send»).
 *
 * Held above the body so the phone can put Save in its sheet footer and the
 * desktop can put it under the form, without either surface holding a second
 * draft.
 */
export function useSeatTickDraft(read: SeatTickSettingsRead): SeatTickDraftState {
  const record = read.record;
  const [draft, setDraft] = useState<SeatTickDraft>(() => draftOf(record));
  const [adopted, setAdopted] = useState<string>(() => signatureOf(record));
  const signature = signatureOf(record);
  if (signature !== adopted) {
    /* Render-phase adoption: the record moved, so the fields move with it
       before this commit paints a form bound to a record nobody holds. */
    setAdopted(signature);
    setDraft(draftOf(record));
  }

  const [maintenance, setMaintenance] = useState<MaintenanceDraft>(() => maintenanceDraftOf(record?.maintenance));
  const [maintenanceAdopted, setMaintenanceAdopted] = useState(() => maintenanceSignatureOf(record));
  const maintenanceSignature = maintenanceSignatureOf(record);
  if (maintenanceSignature !== maintenanceAdopted) {
    setMaintenanceAdopted(maintenanceSignature);
    setMaintenance(maintenanceDraftOf(record?.maintenance));
  }

  const [curation, setCuration] = useState<MaintenanceDraft>(() => ({ enabled: record?.curation?.enabled ?? true, hours: String(record?.curation?.intervalHours ?? 6) }));
  const curationSignature = JSON.stringify([record?.project, record?.curation?.enabled, record?.curation?.intervalHours, record?.curation?.updatedAt]);
  const [curationAdopted, setCurationAdopted] = useState(curationSignature);
  if (curationSignature !== curationAdopted) {
    setCurationAdopted(curationSignature);
    setCuration({ enabled: record?.curation?.enabled ?? true, hours: String(record?.curation?.intervalHours ?? 6) });
  }
  const [autoRotate, setAutoRotate] = useState(() => autoRotateDraftOf(record));
  const [autoAdopted, setAutoAdopted] = useState(() => autoRotateSignatureOf(record));
  const autoSignature = autoRotateSignatureOf(record);
  if (autoSignature !== autoAdopted) { setAutoAdopted(autoSignature); setAutoRotate(autoRotateDraftOf(record)); }
  const storedAutonomy = autonomyView(record);
  const [autonomy, setAutonomy] = useState(() => autonomyDraftOf(storedAutonomy));
  const autonomyRevision = JSON.stringify([storedAutonomy.state, storedAutonomy.until, storedAutonomy.startedAt, storedAutonomy.episode?.updatedAt]);
  const [autonomyAdopted, setAutonomyAdopted] = useState(autonomyRevision);
  if (autonomyRevision !== autonomyAdopted) { setAutonomyAdopted(autonomyRevision); setAutonomy(autonomyDraftOf(storedAutonomy)); }
  const autonomyBase = autonomyDraftOf(storedAutonomy);
  const autonomyDirty = autonomy.enabled !== autonomyBase.enabled || (autonomy.enabled && autonomy.hours !== autonomyBase.hours);
  const [release, setRelease] = useState(() => releaseDraftOf(record));
  const releaseSignature = JSON.stringify([record?.release?.updatedAt, releaseDraftOf(record)]);
  const [releaseAdopted, setReleaseAdopted] = useState(releaseSignature);
  if (releaseSignature !== releaseAdopted) { setReleaseAdopted(releaseSignature); setRelease(releaseDraftOf(record)); }
  const maintainer = useMaintainerRole(true);
  const [runtimeDraft, setRuntimeDraft] = useState<MaintainerRuntime | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [roleSaving, setRoleSaving] = useState(false);
  const [antigravityPending, setAntigravityPending] = useState(false);
  const { t } = useLocale();
  const stored: MaintainerRuntime | null = maintainer.config
    ? { engine: maintainer.config.engine, model: maintainer.config.model, effort: maintainer.config.effort }
    : null;
  const runtime = runtimeDraft ?? stored;
  const roleDirty = !!runtimeDraft && !!stored && !sameRuntime(runtimeDraft, stored);

  const tickChange = changeOf(draft, record);
  const curationChange = maintenanceChangeOf(curation, record?.curation);
  const maintenanceChange = maintenanceChangeOf(maintenance, record?.maintenance);
  const maintenanceDirty = Object.keys(maintenanceChange).length > 0;
  const autoChange = autoRotateChangeOf(autoRotate, record);
  const releaseChange = releaseChangeOf(release, record);
  const change: SeatTickChange = { ...(autonomyDirty ? { autonomy: { enabled: autonomy.enabled, ...(autonomy.enabled && autonomy.hours !== "keep" ? { hours: autonomy.hours === "unlimited" ? null : Number(autonomy.hours) } : {}) } } : {}), ...(Object.keys(releaseChange).length ? { release: releaseChange } : {}), ...tickChange, ...(Object.keys(curationChange).length ? { curation: curationChange } : {}), ...(maintenanceDirty ? { maintenance: maintenanceChange } : {}), ...(Object.keys(autoChange).length ? { autoRotate: autoChange } : {}) };
  const requestDirty = Object.keys(change).length > 0;

  const save = async () => {
    if (read.saving || roleSaving) return;
    setRuntimeError(null);
    /* One request: the removals name each note by place, text and date, so a
       note that moved on the server refuses the whole save. */
    if (requestDirty && await read.save(change) && (change.removeSeatNotes || change.strikeOrders)) setDraft(previous => ({ ...previous, removedNotes: [], struckOrders: [] }));
    if (roleDirty && runtimeDraft) {
      /* A role never lands on Antigravity (Gemini) without the operator's yes to
         that move: the draft waits beside the picker, and nothing is sent. */
      if (runtimeDraft.engine === "antigravity" && stored?.engine !== "antigravity") { setAntigravityPending(true); return; }
      await writeRole(runtimeDraft, false);
    }
  };

  /* The picker shows the new runtime as stored at once; a refusal puts the
     operator's choice back as a draft beside the reason. A mapping that moved
     under the panel shows the current value instead. */
  const writeRole = async (drafted: MaintainerRuntime, confirmed: boolean) => {
    setRuntimeDraft(null);
    setRoleSaving(true);
    const result = await maintainer.save(drafted, { confirmAntigravity: confirmed });
    setRoleSaving(false);
    if (result.ok) return;
    if (result.code === "antigravity_unconfirmed") {
      /* The server saw a move the panel did not: ask, in the operator's words, rather than show its English. */
      setRuntimeDraft(drafted);
      setAntigravityPending(true);
      return;
    }
    setRuntimeError(result.code === "role_presets_audit_unavailable" ? t("onboarding.agents.auditRefused") : result.error);
    if (!result.stale) setRuntimeDraft(drafted);
  };

  const confirmAntigravity = () => {
    if (!runtimeDraft || roleSaving) return;
    setAntigravityPending(false);
    void writeRole(runtimeDraft, true);
  };
  const keepStoredRuntime = () => {
    setAntigravityPending(false);
    setRuntimeDraft(null);
  };

  return {
    release, setRelease,
    draft,
    setDraft,
    curation, setCuration,
    maintenance,
    setMaintenance,
    autoRotate,
    setAutoRotate,
    autonomy,
    setAutonomy,
    storedAutonomy,
    runtime,
    setRuntime: (next) => {
      setRuntimeError(null);
      setAntigravityPending(false);
      setRuntimeDraft(next);
    },
    maintainer,
    runtimeError,
    antigravityPending,
    confirmAntigravity,
    keepStoredRuntime,
    change,
    dirty: requestDirty || roleDirty || autonomyDirty,
    dirtySections: new Set<SeatTickPageKey>([
      ...(["enabled", "wakeIntervalMinutes", "reason", "clearUnknownInstructions", "removeSeatNotes", "untilMinutes"] as const).some(key => key in tickChange) ? ["wakes" as const] : [],
      ...("strikeOrders" in tickChange ? ["orders" as const] : []),
      ...(autonomyDirty ? ["autonomy" as const] : []),
      ...(maintenanceDirty || roleDirty ? ["maintenance" as const] : []),
      ...(Object.keys(curationChange).length ? ["curation" as const] : []),
      ...(Object.keys(autoChange).length ? ["autoRotate" as const] : []),
      ...(Object.keys(releaseChange).length ? ["release" as const] : []),
    ]),
    saving: read.saving || roleSaving,
    save,
  };
}

const DOT: Record<SeatTickReading["tone"], string> = {
  ok: "bg-success",
  pending: "bg-accent",
  warn: "bg-warning",
  muted: "bg-muted",
  unknown: "border border-strong bg-transparent",
};

/** The tone dot: the ACTUAL state, and never the schedule. */
export function SeatTickDot({ tone, className = "" }: { tone: SeatTickReading["tone"]; className?: string }) {
  return <span aria-hidden data-seat-tick-dot={tone} className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[tone]} ${className}`} />;
}

/** The panel's one Save, and the refusal of the write it sent. Rendered by the
    popover under the form and by the sheet in its footer; it renders nothing
    while nothing changed and nothing was refused. */
export function SeatTickActions({ read, state, surface }: {
  read: SeatTickSettingsRead;
  state: SeatTickDraftState;
  surface: "desktop" | "mobile";
}) {
  const { t } = useSeatLocale(read.project);
  const phone = surface === "mobile";
  /* Turbo shows its own refusal under its control. */
  const saveError = read.errorScope === "turbo" ? null : read.error;
  if (!state.dirty && !saveError) return null;
  const overLimit = read.error?.match(/^instructions \(reason\) must be at most 500 UTF-16 code units; actual length is (\d+)\./)
    ?? read.error?.match(/^instructions \(reason\) are (\d+) characters; the limit is 500\. Nothing was stored — shorten the instructions and send them again$/);
  const notesChanged = read.error === SEAT_NOTE_REMOVAL_STALE;
  const instructionsRequired = read.error === "instructions (reason) are required when the tick is disabled or its wake interval changes. Write what the seat should do and when it should stop; a quiet tick without instructions is indistinguishable from a broken one";
  const error = overLimit
    ? t("seatTick.instructionsOverLimitError", { count: Number(overLimit[1]) })
    : instructionsRequired
      ? t("seatTick.instructionsRequiredError")
      : notesChanged
        ? t("seatTick.instruction.notesChangedError")
        : read.error === SEAT_TICK_NOTE_REMOVAL_STALE
          ? t("seatTick.note.changedError")
          : read.error;
  /* Written out rather than interpolated: a Tailwind class assembled from a
     variable is a class Tailwind never sees and never emits. */
  const button = phone
    ? "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-control px-3 text-body font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50"
    : "inline-flex h-7 items-center justify-center gap-1.5 rounded-control px-3 text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50";
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      {saveError ? (
        <p role="alert" data-seat-tick-error className="rounded-control border border-danger/40 bg-danger/10 px-2 py-1.5 text-ui leading-4 text-danger">
          {error}
        </p>
      ) : null}
      {state.dirty ? (
        <button
          type="button"
          data-seat-tick-save
          disabled={!read.record || state.saving}
          onClick={() => void state.save()}
          className={`${button} min-w-0 border border-brand bg-brand text-on-brand shadow-1 active:opacity-90`}
        >
          {state.saving ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
          <span className="truncate">{t(state.saving ? "seatTick.saving" : "seatTick.save")}</span>
        </button>
      ) : null}
    </div>
  );
}

function Toggle({ on, label, phone, disabled, attr, onToggle }: {
  on: boolean;
  label: string;
  phone: boolean;
  disabled: boolean;
  attr: Record<string, string>;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      {...attr}
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`relative ${phone ? "h-7 w-12" : "h-5 w-9"} shrink-0 rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 ${
        on ? "border-accent bg-accent" : "border-border bg-sunken"
      }`}
    >
      <span
        aria-hidden
        className={`absolute top-0.5 ${phone ? "h-5 w-5" : "h-3.5 w-3.5"} rounded-full bg-card shadow-1 transition-all ${
          on ? (phone ? "left-6" : "left-[18px]") : "left-0.5"
        }`}
      />
    </button>
  );
}

/** A line of status: its dot beside the FIRST line of the text, and an
    optional second line under it. */
function StatusLine({ tone, headline, attr, children, dot }: {
  tone: SeatTickReading["tone"];
  headline: string;
  attr: Record<string, string>;
  children?: ReactNode;
  /** A dot in a colour of its own, in place of the tone's. */
  dot?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <p {...attr} className="flex min-w-0 items-start gap-1.5 text-ui text-primary">
        {dot ?? <SeatTickDot tone={tone} className="mt-[5px]" />}
        <span className="min-w-0 break-words">{headline}</span>
      </p>
      {children}
    </div>
  );
}

const LINK = "inline-flex items-center gap-0.5 font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

/** The segments of a status line, joined by a middle dot that stays on the
    line of the segment it follows, so a wrapped line never starts with one. A
    link segment opens what it names: the run's card, or the accounts surface.
    On the phone a link keeps its 44 px hit area through negative margins, so
    the hit area does not stretch the line it sits in. */
function Segments({ segments, phone, onOpened }: { segments: readonly StatusSegment[]; phone: boolean; onOpened?: (() => void) | undefined }) {
  if (segments.length === 0) return null;
  return (
    <p className="pl-3 text-caption leading-4 text-muted">
      {segments.map((segment, index) => (
        <span key={`${segment.kind}-${index}`}>
          {index > 0 ? " " : null}
          {segment.kind === "text" ? (
            <span>{segment.text}</span>
          ) : (
            <button
              type="button"
              data-seat-tick-status-link={segment.kind}
              onClick={() => {
                if (segment.kind === "card") openMaintenanceCard(segment.taskId);
                else requestAccountPanel(segment.engine, "");
                onOpened?.();
              }}
              className={`${LINK} ${phone ? "min-h-11 -my-3.5" : ""}`}
            >
              <span>{segment.text}</span>
              <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden />
            </button>
          )}
          {index < segments.length - 1 ? "\u00A0·" : null}
        </span>
      ))}
    </p>
  );
}

/** Where the panel is: its root list, or one section's page. Held by each
    host beside its draft, so stepping between pages never loses an edit, and
    every opening starts at the root. Moving between pages puts focus on the
    page's way back or on the row that was opened, and the scroller back at
    its top. */
export function useSeatTickPage(scope: () => HTMLElement | null, scroller: () => HTMLElement | null) {
  const [page, setPageState] = useState<SeatTickPage>("root");
  const opened = useRef<SeatTickPageKey | null>(null);
  const moved = useRef(false);
  const setPage = useCallback((next: SeatTickPage) => {
    if (next !== "root") opened.current = next;
    moved.current = true;
    setPageState(next);
  }, []);
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    const root = scope();
    const box = scroller();
    if (box) box.scrollTop = 0;
    /* The row can be gone with the last thing it listed: the first one stands in. */
    const target = page === "root"
      ? root?.querySelector<HTMLElement>(`[data-seat-tick-open="${opened.current ?? ""}"]`) ?? root?.querySelector<HTMLElement>("[data-seat-tick-open]")
      : root?.querySelector<HTMLElement>("[data-seat-tick-back]");
    target?.focus({ preventScroll: true });
  }, [page, scope, scroller]);
  return { page, setPage };
}

/** The title a section's page wears beside «← Back». */
const PAGE_TITLE: Record<SeatTickPageKey, MessageKey> = {
  status: "seatTick.nav.status",
  autonomy: "seatTick.autonomy.head",
  turbo: "seatTick.turbo.head",
  wakes: "seatTick.wakesHead",
  orders: "seatTick.orders.head",
  maintenance: "seatTick.maintenance.head",
  curation: "seatTick.curation.head",
  autoRotate: "seatTick.autoRotate.head",
  release: "seatTick.release.head",
  details: "seatTick.details",
};

/** The way back from a section's page: the desktop's sticky top band, and the
    phone's pinned row under the sheet title. The arrow is in the string. The
    button's negative left margin cancels its own padding and the arrow's side
    bearing, so the arrow's ink lines up with the page's content edge while the
    hit area stays whole. */
export function SeatTickBack({ project, page, phone, onBack }: { project: string; page: SeatTickPageKey; phone: boolean; onBack: () => void }) {
  const { t } = useSeatLocale(project);
  return (
    <div
      data-seat-tick-back-row
      className={phone
        ? "flex min-h-11 w-full shrink-0 items-center gap-2 border-b border-border px-4"
        : "sticky top-0 z-10 -mx-3 -mt-3 flex min-w-0 items-center gap-2 border-b border-border bg-card px-3 py-1.5"}
    >
      <button
        type="button"
        data-seat-tick-back
        aria-label={t("seatTick.nav.backAria")}
        onClick={onBack}
        className={`-ml-1.5 inline-flex ${phone ? "min-h-11 text-body" : "min-h-7 text-ui"} shrink-0 items-center rounded-control px-1 font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40`}
      >
        {t("seatTick.nav.back")}
      </button>
      <h3 data-seat-tick-page-title className={`min-w-0 flex-1 truncate ${phone ? "text-body" : "text-ui"} font-semibold text-primary`}>{t(PAGE_TITLE[page])}</h3>
    </div>
  );
}

/** A section page's first row: «Enable» beside the section's own switch. */
function EnableRow({ row, children }: { row: string; children: ReactNode }) {
  const { t } = useLocale();
  return (
    <div className={`flex min-w-0 items-center gap-2 ${row}`}>
      <span className="min-w-0 flex-1 text-ui text-primary">{t("seatTick.toggle.enable")}</span>
      {children}
    </div>
  );
}

/** One row of the root list: its dot, its title, its value on one line and a
    chevron, with the auto-rotation hint under it. Nothing in it is a control
    of its own; the whole row opens the section's page. */
function RootRow({ row, unsaved, phone, unsavedLabel, onOpen }: { row: SeatTickRootRow; unsaved: boolean; phone: boolean; unsavedLabel: string; onOpen: () => void }) {
  const dot = row.dot === "autonomy"
    ? <span aria-hidden data-seat-tick-dot="autonomy" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tick-3)]" />
    : row.dot === "turbo"
      ? <span aria-hidden data-seat-tick-dot="turbo" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-codex)]" />
      : row.noDot ? <span aria-hidden className="h-1.5 w-1.5 shrink-0" /> : <SeatTickDot tone={row.tone} />;
  return (
    <button
      type="button"
      data-seat-tick-open={row.key}
      onClick={onOpen}
      className={`flex w-full min-w-0 flex-col justify-center gap-0.5 border-t border-border text-left hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 active:bg-sunken ${phone ? "min-h-11 px-4 py-2 text-body" : "min-h-[30px] px-3 py-1 text-ui"}`}
    >
      <span className="flex w-full min-w-0 items-center gap-2">
        {dot}
        <span data-seat-tick-row-title className="min-w-0 shrink truncate text-primary">{row.title}</span>
        {unsaved ? (
          <span data-seat-tick-row-unsaved className="inline-flex shrink-0 items-center">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-accent" />
            <span className="sr-only">{unsavedLabel}</span>
          </span>
        ) : null}
        <span data-seat-tick-row-value className="ml-auto shrink-0 whitespace-nowrap pl-2 text-right text-secondary tabular-nums">{row.value}</span>
        <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted" />
      </span>
      {row.hint ? (
        <span data-seat-tick-row-hint className={`block min-w-0 pl-3.5 pr-5 ${phone ? "text-label" : "text-caption"} leading-4 ${row.hint.warn ? "text-warning" : "text-muted"}`}>{row.hint.text}</span>
      ) : null}
    </button>
  );
}

export function SeatTickBody({ project, projectName, read, state, surface, actions, onOpenedCard, page = "root", onPage = () => {} }: {
  project: string;
  projectName: string;
  read: SeatTickSettingsRead;
  state: SeatTickDraftState;
  surface: "desktop" | "mobile";
  /** Where this surface puts Save. Null on the phone, whose sheet footer
      renders the same node at the thumb. */
  actions: ReactNode;
  /** Called after a status link opened a card or the accounts: the popover
      closes itself so it does not sit over what it opened. */
  onOpenedCard?: () => void;
  /** The page shown: the root list or one section. The host holds it. */
  page?: SeatTickPage;
  onPage?: (page: SeatTickPage) => void;
}) {
  const { t, locale } = useSeatLocale(project);
  // eslint-disable-next-line react-hooks/purity -- this snapshot only formats the current status reading.
  const now = Date.now();
  const reading = seatTickReading(read, now, t);
  const record = read.record;
  const { draft, setDraft } = state;
  const releaseMismatch = record?.release?.status.observation?.reason === "release-version-mismatch";
  const maintenance = record?.maintenance;
  const maintenanceView = maintenanceReading(maintenance, now, locale, t, state.maintainer.config?.engine === "claude" ? "claude" : "codex");

  /* The count is what Save would store, previewed by the helper the server
     checks its limit with. */
  const instructionLines = record ? seatTickInstructionLines(record.settings) : [];
  const edit = instructionEditOf(draft, record);
  const notes = instructionLines.flatMap((line, index) => isSeatNote(line) ? [{ line, index, removed: !!edit.removeSeatNotes?.some(note => note.index === index) }] : []);
  const preview = record ? previewSeatTickInstructions(record.settings, edit, PREVIEW_AUTHOR, "") : null;
  const stored = preview?.ok ? preview.lines : instructionLines;
  const instructionLength = stored.map(line => line.text).join("\n").length;
  const keptNotes = stored.filter(isSeatNote);
  /* Over the limit the notes figure is the sum of the counts on their rows;
     the field takes the rest, line breaks included, so the two add up to the
     counter. */
  const notesLength = keptNotes.reduce((sum, line) => sum + line.text.length, 0);
  const fieldLength = instructionLength - notesLength;
  const overLimit = instructionLength > 500;
  const hint = [
    t("seatTick.reasonHint"),
    stored.some(hasUnknownAuthor) ? t("seatTick.reasonHintUnknown") : null,
    notes.length > 0 ? t("seatTick.reasonHintNotes") : null,
    t("seatTick.reasonHintSchedule"),
  ].filter(Boolean).join(" ");
  const counted = instructionLength >= 450;
  const phone = surface === "mobile";
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const turbo = useTurboControl(read, now);

  /* The field can contain a standing instruction. Grow it on every draft
     change, when a saved value is loaded, and when the Wakes page mounts it,
     so opening the page shows the whole note without making a long
     instruction take over the panel. A page that grows past the panel's
     height gains a scrollbar, which narrows the field and rewraps its text,
     so a change of the field's width fits it again. */
  useLayoutEffect(() => {
    const field = reasonRef.current;
    if (!field) return;
    const fit = () => {
      field.style.height = "auto";
      field.style.height = `${field.scrollHeight + 2}px`;
      /* Collapsing the field to measure it can drop the panel's scrollbar, so
         the first reading is taken at the wider width; read again once the
         height is back and the scrollbar with it. */
      if (field.scrollHeight > field.clientHeight) field.style.height = `${field.scrollHeight + 2}px`;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      fit();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [draft.reason, page]);

  /* A Save that ends in the Antigravity question or a refused runtime shows it
     beside the picker, so the panel goes there. */
  const agentAttention = state.antigravityPending || !!state.runtimeError;
  const hadAgentAttention = useRef(agentAttention);
  useEffect(() => {
    if (agentAttention && !hadAgentAttention.current && page !== "maintenance") onPage("maintenance");
    hadAgentAttention.current = agentAttention;
  }, [agentAttention, page, onPage]);

  /* A page whose section the record no longer carries falls back to the list,
     and the host with it: Save can end the last order from its own page. */
  const shown: SeatTickPage = page === "maintenance" && !(maintenance && maintenanceView) ? "root"
    : page === "orders" && !hasOrders(record) ? "root"
      : page === "curation" && !record?.curation ? "root"
        : page === "autoRotate" && !record?.autoRotate ? "root"
          : page === "release" && !record?.release?.available ? "root"
            : page;
  const sectionGone = shown !== page && !!record && record.view !== "summary";
  useEffect(() => { if (sectionGone) onPage("root"); }, [sectionGone, onPage]);

  const storedUntil = record?.settings.until ?? null;
  const row = phone ? "min-h-11" : "min-h-7";
  const control = phone
    ? "h-11 rounded-control border border-border bg-card px-2.5 text-body text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
    : "h-7 rounded-control border border-border bg-card px-2 text-ui text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

  // The summary deliberately contains no editable panel record. Wait for the
  // full read before offering fields that could otherwise submit defaults.
  if (!record || record.view === "summary") return (
    <div data-seat-tick-body={project} className={phone ? "px-4 pb-3" : "p-3"}>
      <p role="status" data-seat-tick-summary className="text-ui text-secondary">
        {reading.status.headline}
      </p>
      {actions}
    </div>
  );

  /* Until belongs to a tick that leaves the defaults. Instructions stand at
     every cadence. The interval is shown while wakes are enabled. */
  const leavesDefaults = !draft.enabled || draft.interval.trim() !== "";
  const typedInterval = Number(draft.interval);
  const checkEvery = record.policy.checkIntervalMinutes ?? null;
  const intervalHint = checkEvery === null
    ? t("seatTick.intervalHintChecksOff")
    : draft.interval.trim() !== "" && Number.isFinite(typedInterval) && typedInterval < checkEvery
      ? t("seatTick.intervalHint", { every: checkEvery })
      : null;

  const rows = shown === "root" ? seatTickRootRows({
    record,
    reading,
    wakes: draft,
    notes: keptNotes.length,
    struckOrders: draft.struckOrders,
    autonomy: state.autonomy,
    storedAutonomy: state.storedAutonomy,
    turbo: { state: turbo.state, on: turbo.on, answer: turbo.answer },
    maintenance: state.maintenance,
    maintenanceView,
    curation: state.curation,
    autoRotate: state.autoRotate,
    release: state.release,
  }, now, locale, t) : [];

  const wakes = (
    <div data-seat-tick-wakes className="flex min-w-0 flex-col gap-2">
      <EnableRow row={row}>
        <Toggle
          on={draft.enabled}
          label={t(draft.enabled ? "seatTick.disableAria" : "seatTick.enableAria")}
          phone={phone}
          disabled={state.saving}
          attr={{ "data-seat-tick-enabled": String(draft.enabled) }}
          onToggle={() => { setDraft(previous => ({ ...previous, enabled: !previous.enabled })); if (draft.enabled) state.setAutonomy(previous => ({ ...previous, enabled: false })); }}
        />
      </EnableRow>

      {draft.enabled ? (
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-ui text-primary">{t("seatTick.intervalLabel")}</span>
          <input
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            data-seat-tick-interval
            value={draft.interval}
            disabled={state.saving}
            placeholder={t("seatTick.intervalPlaceholder", { minutes: record.defaultWakeIntervalMinutes ?? 60 })}
            onChange={(event) => setDraft((previous) => ({ ...previous, interval: event.target.value }))}
            className={`${control} w-full tabular-nums disabled:opacity-50`}
          />
          {intervalHint ? <span data-seat-tick-interval-hint className="text-caption leading-4 text-muted">{intervalHint}</span> : null}
        </label>
      ) : null}

      {leavesDefaults ? (
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-ui text-primary">{t("seatTick.untilLabel")}</span>
          <Select
            roomy={phone}
            data-seat-tick-until
            value={draft.until}
            disabled={state.saving}
            onChange={(event) => setDraft((previous) => ({ ...previous, until: event.target.value }))}
            className={phone ? "h-11 w-full" : "w-full"}
          >
            {/* The expiry the record already carries, as a local time: every
                choice below is «from now», and picking one of them would move
                an expiry the operator never touched. */}
            {storedUntil ? (
              <option value="keep">
                {t("seatTick.untilKeep", { time: seatTickLocalTime(storedUntil, now, locale) ?? storedUntil })}
              </option>
            ) : null}
            {UNTIL_CHOICES.map((choice) => (
              <option key={choice.value || "stands"} value={choice.value}>{t(choice.key)}</option>
            ))}
          </Select>
        </label>
      ) : null}

      <label className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <span className="text-ui text-primary">{t("seatTick.reasonLabel")}</span>
          {/* Over the limit the phone gives the counter its own line under
              the label, at label size: Save refuses until it is fixed. */}
          {counted ? (
            <span
              data-seat-tick-character-count={instructionLength}
              aria-live="polite"
              className={overLimit
                ? `${phone ? "w-full text-label" : "text-caption"} leading-4 text-danger`
                : "text-caption leading-4 text-muted"}
            >
              {t("seatTick.instructionsCharacterCount", { count: instructionLength })}
              {overLimit ? (
                <span data-seat-tick-over-limit> · {t("seatTick.instructionsOverLimit", { over: instructionLength - 500 })}</span>
              ) : null}
            </span>
          ) : null}
        </div>
        <textarea
          ref={reasonRef}
          aria-describedby={`seat-tick-instructions-${surface}`}
          rows={2}
          data-seat-tick-reason
          value={draft.reason}
          disabled={state.saving}
          onChange={(event) => setDraft((previous) => ({ ...previous, reason: event.target.value }))}
          className={`min-h-0 w-full resize-none overflow-hidden rounded-control border border-border bg-card px-2 py-1.5 ${phone ? "text-body" : "text-ui"} text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50`}
        />
        {overLimit ? (
          <span data-seat-tick-over-limit-split className={`${phone ? "text-label" : "text-caption"} leading-4 text-danger`}>
            {keptNotes.length
              ? t("seatTick.instructionsOverLimitSplit", { field: fieldLength, notes: notesLength })
              : t("seatTick.instructionsOverLimitField")}
          </span>
        ) : null}
        <span id={`seat-tick-instructions-${surface}`} data-seat-tick-instructions-hint className="text-caption leading-4 text-muted">{hint}</span>
      </label>

      {notes.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-ui text-primary">{t("seatTick.instruction.notesHead")}</p>
          <ul data-seat-tick-instruction-lines className="flex min-w-0 flex-col gap-2 text-ui">
            {notes.map(({ line, index, removed }) => {
              /* Legatus signs its own note by its name, on whichever seat it wrote it. */
              const author = t(line.author?.kind === "legatus" ? "legatus.title" : line.author?.kind === "manager" ? "seatTick.instruction.seat" : "seatTick.instruction.agent");
              return (
                <li key={index} data-seat-tick-instruction-line data-seat-tick-note-removed={removed ? "" : undefined} className="flex min-w-0 items-start gap-2">
                  {/* The author line sits level with the button's label. */}
                  <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${phone ? "pt-3.5" : "pt-1.5"}`}>
                    <p data-seat-tick-note-meta className="min-w-0 break-words text-caption leading-4 text-muted">
                      <span>{author}</span>
                      {" · "}
                      {line.at ? <time dateTime={line.at}>{seatTickLocalTime(line.at, now, locale) ?? line.at}</time> : t("seatTick.instruction.dateUnknown")}
                      {counted ? <>{" · "}<span data-seat-tick-note-characters className="whitespace-nowrap">{t("seatTick.instruction.characters", { count: line.text.length })}</span></> : null}
                    </p>
                    <p className={`whitespace-pre-wrap break-words ${removed ? "text-muted line-through" : "text-primary"}`}>{line.text}</p>
                    {removed ? <p data-seat-tick-note-removed-label className="text-caption leading-4 text-muted">{t("seatTick.instruction.removed")}</p> : null}
                  </div>
                  <button
                    type="button"
                    data-seat-tick-remove-note={removed ? "undo" : "remove"}
                    aria-label={t(removed ? "seatTick.instruction.undoAria" : "seatTick.instruction.removeAria", { author })}
                    disabled={state.saving}
                    onClick={() => setDraft(previous => ({
                      ...previous,
                      removedNotes: removed
                        ? previous.removedNotes.filter(note => note.text !== line.text || note.at !== line.at)
                        : [...previous.removedNotes, { index, text: line.text, at: line.at }],
                    }))}
                    className={`inline-flex ${phone ? "min-h-11 min-w-11" : "h-7"} shrink-0 items-center justify-center rounded-control px-1 text-ui font-semibold text-secondary hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50`}
                  >
                    {t(removed ? "seatTick.instruction.undo" : "seatTick.instruction.remove")}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <SeatTickConclusions project={project} record={record} read={read} saving={state.saving} now={now} locale={locale} phone={phone} />

      {reading.offDefault ? (
        <button
          type="button"
          data-seat-tick-restore
          disabled={state.saving}
          onClick={() => {
            /* Restore the cadence while keeping the standing instructions. */
            void read.save({ enabled: true, wakeIntervalMinutes: null, untilMinutes: null });
          }}
          className={`inline-flex ${phone ? "min-h-11" : "h-7"} items-center gap-1.5 self-start rounded-control px-1 text-ui font-semibold text-secondary hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50`}
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          <span className="truncate">{t("seatTick.restore")}</span>
        </button>
      ) : null}
    </div>
  );

  const content: Record<SeatTickPageKey, () => ReactNode> = {
    /* STATUS — read only, each fact once. */
    status: () => (
      <div data-seat-tick-status className="flex min-w-0 flex-col gap-1.5">
        <StatusLine tone={reading.tone} headline={reading.status.headline} attr={{ "data-seat-tick-summary": "" }}>
          {reading.status.detail ? (
            <p data-seat-tick-status-detail className="pl-3 text-caption leading-4 text-muted">{reading.status.detail}</p>
          ) : null}
        </StatusLine>
        {/* THAT a store failed belongs here; WHAT it said does not. An
            `Error.message` off the state store carries the absolute path it
            failed to open, and Details is the one page this control lets ids,
            keys and paths into (#1681 acceptance 6). */}
        {read.answer?.stateError ? (
          <p role="status" data-seat-tick-state-unreadable className="pl-3 text-caption leading-4 text-warning">{t("seatTick.stateUnreadable")}</p>
        ) : null}
        {read.answer?.journalError ? (
          <p role="status" data-seat-tick-journal-unreadable className="pl-3 text-caption leading-4 text-warning">{t("seatTick.journalUnreadable")}</p>
        ) : null}
        {releaseMismatch ? <p data-seat-tick-release-reason data-seat-tick-release-reason-top role="status" className="text-caption leading-4 text-warning">{t("seatTick.release.wait.versionMismatch")}</p> : null}
        {state.storedAutonomy.state !== "off" ? <AutonomyStatus stored={state.storedAutonomy} now={now} locale={locale} /> : null}
        <TurboStatus control={turbo} now={now} locale={locale} />
        {maintenanceView ? (
          <StatusLine tone={maintenanceView.tone} headline={maintenanceView.status.headline} attr={{ "data-seat-tick-maintenance-summary": "", "data-seat-tick-maintenance-state": maintenanceView.state }}>
            <Segments segments={maintenanceView.status.segments} phone={phone} onOpened={onOpenedCard} />
          </StatusLine>
        ) : null}
      </div>
    ),
    autonomy: () => <SeatTickAutonomy project={project} state={state} row={row} phone={phone} now={now} locale={locale} wakesOn={record.settings.enabled === true} />,
    turbo: () => <SeatTickTurboPage turbo={turbo} row={row} phone={phone} now={now} locale={locale} />,
    wakes: () => wakes,
    /* THE OPERATOR'S ORDERS in force; striking one out waits for Save. */
    orders: () => <SeatTickOrders project={project} orders={record.orders} struck={draft.struckOrders} phone={phone} disabled={state.saving} now={now}
      onStrike={(id, strike) => setDraft(previous => ({ ...previous, struckOrders: strike ? [...previous.struckOrders, id] : previous.struckOrders.filter(held => held !== id) }))} />,
    maintenance: () => maintenance && maintenanceView ? (
      <SeatTickMaintenance project={read.project} maintenance={maintenance} view={maintenanceView} state={state} control={control} row={row} phone={phone} onOpenedCard={onOpenedCard} />
    ) : null,
    curation: () => record.curation ? <SeatTickCuration value={record.curation} state={state} control={control} row={row} phone={phone} now={now} locale={locale} onOpened={onOpenedCard} /> : null,
    autoRotate: () => record.autoRotate ? <SeatTickAutoRotate project={project} value={record.autoRotate} state={state} control={control} row={row} phone={phone} now={now} locale={locale} /> : null,
    release: () => record.release?.available ? <SeatTickRelease value={record.release} state={state} control={control} row={row} phone={phone} now={now} locale={locale} tickEnabled={record.effective.enabled} /> : null,
    /* DETAILS — the only page an id, a path or journal text may appear on. */
    details: () => <SeatTickDetails project={project} record={record} read={read} saving={state.saving} autonomy={state.storedAutonomy} lastDelivery={reading.lastDelivery} now={now} locale={locale} phone={phone} />,
  };

  return (
    <div
      data-seat-tick-body={project}
      data-seat-tick-state={reading.state}
      data-seat-tick-page={shown}
      className={`flex min-w-0 flex-col ${shown === "root" ? (phone ? "pb-1" : "pt-3") : `gap-3 ${phone ? "px-4 pb-3 pt-3" : "p-3"}`}`}
    >
      {shown === "root" ? (
        <>
          {/* The phone's sheet header already says «Seat tick · <project>»;
              the desktop popover has no header of its own, so it keeps it. */}
          {phone ? null : (
            <p className="min-w-0 truncate px-3 pb-2 text-label font-semibold text-secondary" title={projectName}>
              {t("seatTick.head", { project: projectName })}
            </p>
          )}
          <nav data-seat-tick-list aria-label={t("seatTick.nav.listAria")} className={`flex min-w-0 flex-col ${phone ? "[&>button:first-child]:border-t-0" : ""}`}>
            {rows.map((entry) => (
              <RootRow key={entry.key} row={entry} phone={phone} unsaved={state.dirtySections.has(entry.key)} unsavedLabel={t("seatTick.nav.unsaved")} onOpen={() => onPage(entry.key)} />
            ))}
          </nav>
        </>
      ) : (
        <>
          {phone ? null : <SeatTickBack project={project} page={shown} phone={false} onBack={() => onPage("root")} />}
          {content[shown]()}
        </>
      )}
      <TurboDialog control={turbo} phone={phone} locale={locale} />

      {/* On the desktop the popover scrolls under its own cap, so the Save
          sticks to the bottom edge of what is visible on every page; the
          phone's sits in the sheet's footer. */}
      {actions ? (
        <div data-seat-tick-actions className={`flex min-w-0 ${phone ? "" : `sticky bottom-0 z-10 border-t border-border bg-card px-3 py-2 ${shown === "root" ? "" : "-mx-3 -mb-3"}`}`}>{actions}</div>
      ) : null}
    </div>
  );
}

/** The status line while an episode stands. Its dot wears
    the ring's colour (`--tick-3`, the ramp's violet the ring's `--autonomy` names), so the line reads as
    the same mode the chip shows; green stays the health dot's. Who turned it
    on is in Details. */
function AutonomyStatus({ stored, now, locale }: { stored: AutonomyView; now: number; locale: string }) {
  const { t } = useLocale();
  const started = seatTickLocalTime(stored.startedAt, now, locale) ?? t("seatTick.unknown");
  const left = stored.until ? Math.max(0, Date.parse(stored.until) - now) : null;
  const headline = stored.until && left !== null
    ? t("seatTick.autonomy.status", {
      time: seatTickLocalTime(stored.until, now, locale) ?? t("seatTick.unknown"),
      left: t("seatTick.autonomy.left", { h: Math.floor(left / 3_600_000), m: Math.floor((left % 3_600_000) / 60_000) }),
    })
    : t("seatTick.autonomy.statusUnlimited", { time: started });
  return (
    <StatusLine tone="ok" headline={headline} attr={{ "data-seat-tick-autonomy-summary": "" }}
      dot={<span aria-hidden data-seat-tick-dot="autonomy" className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tick-3)]" />} />
  );
}

/** (docs/design/full-autonomy-mode.md §2.3): the page, built from the
    panel's own Toggle, Select and caption. Turning it on turns the wakes on in
    the same draft, because the mode works through them; the hint that says so
    shows only while the stored wakes are off. */
function SeatTickAutonomy({ project, state, row, phone, now, locale, wakesOn }: { project: string; state: SeatTickDraftState; row: string; phone: boolean; now: number; locale: string; wakesOn: boolean }) {
  const { t } = useSeatLocale(project);
  const { autonomy: draft, setAutonomy: setDraft, storedAutonomy: stored } = state;
  const unlimited = stored.state === "unlimited";
  const storedEnd = stored.state === "off" ? null : unlimited ? t("seatTick.autonomy.unlimited") : t("seatTick.autonomy.keep", { time: seatTickLocalTime(stored.until, now, locale) ?? t("seatTick.unknown") });
  return <div data-seat-tick-autonomy-section className="flex min-w-0 flex-col gap-2">
    {stored.state !== "off" ? <AutonomyStatus stored={stored} now={now} locale={locale} /> : null}
    <EnableRow row={row}>
      <Toggle on={draft.enabled} label={t(draft.enabled ? "seatTick.autonomy.disableAria" : "seatTick.autonomy.enableAria")}
        phone={phone} disabled={state.saving} attr={{ "data-seat-tick-autonomy-enabled": String(draft.enabled) }}
        onToggle={() => {
          const next = !draft.enabled;
          setDraft(previous => ({ ...previous, enabled: next }));
          if (next) state.setDraft(previous => (previous.enabled ? previous : { ...previous, enabled: true }));
        }} />
    </EnableRow>
    <p data-seat-tick-autonomy-about className="text-caption leading-4 text-secondary">{t("seatTick.autonomy.about")}</p>
    {draft.enabled ? <label className="flex min-w-0 flex-col gap-1">
      <span className="text-ui text-primary">{t("seatTick.autonomy.durationLabel")}</span>
      <Select roomy={phone} data-seat-tick-autonomy-duration value={draft.hours} disabled={state.saving}
        onChange={event => setDraft(previous => ({ ...previous, hours: event.target.value }))}
        className={phone ? "h-11 w-full" : "w-full"}>
        {storedEnd ? <option value="keep">{storedEnd}</option> : null}
        {AUTONOMY_HOURS.map(hours => hours === Infinity
          ? unlimited ? null : <option key="unlimited" value="unlimited">{t("seatTick.autonomy.unlimited")}</option>
          : <option key={hours} value={String(hours)}>{t("seatTick.autonomy.hours", { n: hours })}</option>)}
      </Select>
    </label> : null}
    {draft.enabled && stored.state === "off" && !wakesOn ? <p data-seat-tick-autonomy-wakes className="text-caption leading-4 text-muted">{t("seatTick.autonomy.wakesToo")}</p> : null}
  </div>;
}

/** Turbo's page (docs/design/turbo-mode.md §6): its status while on, the
    «Форсаж» switch on the enable row, and its caption. It saves at once,
    apart from the panel's Save. */
function SeatTickTurboPage({ turbo, row, phone, now, locale }: { turbo: TurboControl; row: string; phone: boolean; now: number; locale: string }) {
  const { t } = useLocale();
  const captionId = `turbo-about-${phone ? "mobile" : "desktop"}`;
  return <div data-seat-tick-turbo className="flex min-w-0 flex-col gap-2">
    <TurboStatus control={turbo} now={now} locale={locale} />
    <div data-turbo-row className={`flex min-w-0 items-center gap-2 ${row}`}>
      <span data-turbo-head className="min-w-0 flex-1 text-ui text-primary">{t("seatTick.toggle.enable")}</span>
      <TurboSwitch control={turbo} phone={phone} describedBy={captionId} />
    </div>
    <TurboCaption control={turbo} id={captionId} />
  </div>;
}

function SeatTickRelease({ value, state, control, row, phone, now, locale, tickEnabled }: {
  value: NonNullable<SeatTickSettingsAnswer["release"]>; state: SeatTickDraftState; control: string; row: string; phone: boolean; now: number; locale: "en" | "uk"; tickEnabled: boolean;
}) {
  const { t } = useLocale();
  const draft = state.release;
  const observation = value.status.observation;
  const reasons: Record<string, MessageKey> = { "releases-off": "seatTick.release.wait.off", "tick-off": "seatTick.release.wait.tick", "merge-off": "seatTick.release.wait.merge", "release-in-flight": "seatTick.release.wait.flight", "release-version-mismatch": "seatTick.release.wait.versionMismatch", "checks-red": "seatTick.release.wait.checks", "checks-pending": "seatTick.release.wait.checks", rollback: "seatTick.release.wait.rollback", hold: "seatTick.release.wait.hold", "no-cut": "seatTick.release.wait.cut", draining: "seatTick.release.wait.deploy", deploying: "seatTick.release.wait.deploy", gap: "seatTick.release.wait.gap", changes: "seatTick.release.wait.changes", "declined-cut": "seatTick.release.wait.declined" };
  const reason = !value.enabled && !value.status.request && !value.status.live ? "seatTick.release.wait.off" : !tickEnabled ? "seatTick.release.wait.tick" : observation?.reason.startsWith("capture-tools:") ? "seatTick.release.wait.tools" : observation?.reason ? reasons[observation.reason] : null;
  return <div data-seat-tick-release className="flex min-w-0 flex-col gap-2">
    {reason ? <p data-seat-tick-release-reason role="status" className="text-caption leading-4 text-warning">{t(reason)}</p> : null}
    <EnableRow row={row}>
      <Toggle on={draft.enabled} label={t(draft.enabled ? "seatTick.release.disableAria" : "seatTick.release.enableAria")} disabled={state.saving}
        onToggle={() => state.setRelease({ ...draft, enabled: !draft.enabled })} phone={phone} attr={{ "data-seat-tick-release-enabled": String(draft.enabled) }} />
    </EnableRow>
    <p data-seat-tick-release-about className="text-caption leading-4 text-secondary">{t("seatTick.release.about")}</p>
    <label className={`flex items-center gap-2 ${row} cursor-pointer text-ui text-primary`}>
      <span className="min-w-0 flex-1">{t("seatTick.release.ask")}</span>
      <input data-seat-tick-release-ask type="checkbox" checked={draft.ask} disabled={state.saving} className={phone ? "size-6" : "size-4"}
        onChange={event => state.setRelease({ ...draft, ask: event.target.checked })} />
    </label>
    {([{ field: "changes", label: "changesLabel", min: 1, max: 500 }, { field: "hours", label: "hoursLabel", min: 1, max: 720 }] as const).map(({ field, label, min, max }) =>
      <label className={`flex items-center gap-2 ${row}`} key={field}><span className="min-w-0 flex-1 text-ui text-primary">{t(`seatTick.release.${label}`)}</span>
        <input type="number" min={min} max={max} data-seat-tick-release-field={field} value={draft[field]} disabled={state.saving}
          className={`${control} w-20 shrink-0 rounded border border-border bg-input px-2 text-ui text-primary`}
          onChange={event => state.setRelease({ ...draft, [field]: event.target.value })} /></label>)}
    {observation ? <p className="text-caption leading-4 text-secondary">{t("seatTick.release.count", { count: observation.count, target: value.minChanges })}</p> : null}
    {observation ? <p className="text-caption text-muted">{t("seatTick.release.last", { version: observation.lastTag })}</p> : null}
    {observation?.reason === "gap" ? <p className="text-caption text-muted">{t("seatTick.release.next", { time: seatTickLocalTime(new Date(observation.nextEligibleAt).toISOString(), now, locale) ?? t("seatTick.unknown") })}</p> : null}
    {value.status.hold && !draft.clearHold ? <div className={`flex items-center gap-2 ${row}`}>
      <p className="min-w-0 flex-1 text-caption text-warning [overflow-wrap:anywhere]">{value.status.hold.reason}</p>
      <button type="button" data-seat-tick-release-clear className={`${control} shrink-0 rounded border border-border px-2 text-caption`} disabled={state.saving}
        onClick={() => state.setRelease({ ...draft, clearHold: true })}>{t("seatTick.release.clear")}</button>
    </div> : null}
  </div>;
}

function SeatTickAutoRotate({ project, value, state, control, row, phone, now, locale }: {
  project: string; value: NonNullable<SeatTickSettingsAnswer["autoRotate"]>; state: SeatTickDraftState;
  control: string; row: string; phone: boolean; now: number; locale: string;
}) {
  const { t } = useSeatLocale(project);
  const { autoRotate: draft, setAutoRotate: setDraft } = state;
  return <div data-seat-tick-auto-rotate className="flex min-w-0 flex-col gap-2">
    <EnableRow row={row}>
      <Toggle on={draft.enabled} label={t(draft.enabled ? "seatTick.autoRotate.disableAria" : "seatTick.autoRotate.enableAria")}
        phone={phone} disabled={state.saving} attr={{ "data-seat-tick-auto-rotate-enabled": String(draft.enabled) }}
        onToggle={() => setDraft(previous => ({ ...previous, enabled: !previous.enabled }))} />
    </EnableRow>
    <p data-seat-tick-auto-rotate-about className="text-caption leading-4 text-secondary">{t("seatTick.autoRotate.about")}</p>
    {draft.enabled ? <label className={`flex min-w-0 items-center gap-2 ${row}`}>
      <span className="min-w-0 flex-1 text-ui text-primary">{t("seatTick.autoRotate.thresholdLabel")}</span>
      <input type="number" min={value.minPercent} max={value.maxPercent} step={1} inputMode="numeric" data-seat-tick-auto-rotate-threshold
        value={draft.percent} disabled={state.saving} placeholder={t("seatTick.autoRotate.thresholdPlaceholder", { percent: value.defaultPercent })}
        onChange={event => setDraft(previous => ({ ...previous, percent: event.target.value }))}
        className={`${control} ${phone ? "w-24" : "w-20"} shrink-0 text-right tabular-nums disabled:opacity-50`} />
    </label> : null}
    {draft.enabled ? <label className="flex min-w-0 flex-col gap-0.5">
      <span className={`flex min-w-0 items-center gap-2 ${row}`}>
        <span className="min-w-0 flex-1 text-ui text-primary">{t("seatTick.autoRotate.ageLabel")}</span>
        <input type="number" min={0} max={value.maxAgeLimit ?? 168} step={1} inputMode="numeric" data-seat-tick-auto-rotate-age
          aria-describedby={`seat-tick-age-hint-${phone ? "mobile" : "desktop"}`}
          value={draft.hours} disabled={state.saving} placeholder={String(value.defaultAgeHours ?? 6)}
          onChange={event => setDraft(previous => ({ ...previous, hours: event.target.value }))}
          className={`${control} ${phone ? "w-24" : "w-20"} shrink-0 text-right tabular-nums disabled:opacity-50`} />
      </span>
      <span id={`seat-tick-age-hint-${phone ? "mobile" : "desktop"}`} data-seat-tick-auto-rotate-age-hint className="text-caption leading-4 text-muted">{t("seatTick.autoRotate.ageHint")}</span>
    </label> : null}
    {draft.enabled && value.compaction ? <p data-seat-tick-auto-rotate-compaction role="status" className="min-w-0 break-words text-caption leading-4 text-secondary">
      {t("seatTick.autoRotate.compaction", { compact: Math.round(value.compaction.compactAtTokens / 1000), rotate: Math.round(value.compaction.rotateAtTokens / 1000) })}
    </p> : null}
    {value.lastAttempt ? <p data-seat-tick-auto-rotate-failed role="status" className="min-w-0 break-words text-caption leading-4 text-warning">
      {/* The engine's error is English and technical; the reply keeps it for agents. */}
      {t("seatTick.autoRotate.lastFailed", { time: seatTickLocalTime(value.lastAttempt.startedAt, now, locale) ?? t("seatTick.unknown"),
        next: seatTickLocalTime(value.lastAttempt.nextAttemptAt, now, locale) ?? t("seatTick.unknown") })}
    </p> : null}
    {value.windowKnown === false ? <p data-seat-tick-auto-rotate-window-unknown role="status" className="min-w-0 break-words text-caption leading-4 text-warning">{t("seatTick.autoRotate.windowUnknown")}</p> : null}
  </div>;
}

function SeatTickCuration({ value, state, control, row, phone, now, locale, onOpened }: {
  value: CurationAnswer; state: SeatTickDraftState; control: string; row: string; phone: boolean; now: number; locale: string; onOpened?: () => void;
}) {
  const { t } = useLocale();
  const { curation: draft, setCuration: setDraft } = state;
  const run = value.lastRun;
  const running = value.live;
  const launch = running?.launch;
  const liveState = running?.state === "running" ? "running" : launch?.state ?? "starting";
  const failures: Record<string, string> = {
    "no-account": t("roleMemory.failure.noAccount"), "no-repository": t("roleMemory.failure.noRepository"),
    "launch-refused": t("roleMemory.failure.launchRefused"), "launch-failed": t("roleMemory.failure.launchFailed"),
    "launch-preparation": t("roleMemory.failure.launchPreparation"), "host-died": t("roleMemory.failure.hostDied"),
    "turn-error": t("roleMemory.failure.turnError"), "timed-out": t("roleMemory.failure.timedOut"),
  };
  // The headline already says that the rules went unread, or that work is left; the cause is in the detail.
  const failure = !run?.failure || run.failure === "rules-unread" ? run?.detail ?? null
    : `${failures[run.failure] ?? run.failure}${run.detail ? `: ${run.detail}` : ""}`;
  const endedAt = run ? seatTickLocalTime(run.endedAt ?? run.claimedAt, now, locale) ?? t("seatTick.unknown") : null;
  const startedAt = running ? seatTickLocalTime(running.claimedAt, now, locale) : null;
  const nextAt = seatTickLocalTime(value.nextRunAt, now, locale);
  const runCounts = run && value.runsError === null ? run.counts : undefined;
  const counts = runCounts ? ([
    ["calls", "seatTick.curation.count.calls"],
    ["changed", "seatTick.curation.count.changed"],
    ["rewritten", "seatTick.curation.count.rewritten"],
    ["merged", "seatTick.curation.count.merged"],
    ["moved", "seatTick.curation.count.moved"],
    ["split", "seatTick.curation.count.split"],
    ["archived", "seatTick.curation.count.archived"],
    ["restored", "seatTick.curation.count.restored"],
  ] as const).flatMap(([key, label]) => {
    const count = runCounts[key];
    return count > 0 ? [t(label, { count })] : [];
  }).join(" · ") : "";
  const next = value.waitingOn
    ? t(`seatTick.curation.${value.waitingOn}`)
    : (nextAt
      ? t(run ? "seatTick.maintenance.next.at" : "seatTick.maintenance.next.firstRun", { time: nextAt })
      : t("seatTick.unknown"));
  return <div data-seat-tick-curation={value.live ? "running" : value.enabled ? "on" : "off"} className="flex min-w-0 flex-col gap-2">
    <EnableRow row={row}>
      <Toggle on={draft.enabled} label={t(draft.enabled ? "seatTick.curation.disableAria" : "seatTick.curation.enableAria")} phone={phone} disabled={state.saving}
        attr={{ "data-seat-tick-curation-enabled": String(draft.enabled) }} onToggle={() => setDraft(previous => ({ ...previous, enabled: !previous.enabled }))} />
    </EnableRow>
    {draft.enabled ? <label className={`flex min-w-0 items-center gap-2 ${row}`}>
      <span className="min-w-0 flex-1 text-ui text-primary">{t("seatTick.maintenance.intervalLabel")}</span>
      <input type="number" min={value.minIntervalHours} max={value.maxIntervalHours} step={1} inputMode="numeric" data-seat-tick-curation-interval
        value={draft.hours} disabled={state.saving} onChange={event => setDraft(previous => ({ ...previous, hours: event.target.value }))}
        className={`${control} ${phone ? "w-24" : "w-20"} shrink-0 text-right tabular-nums disabled:opacity-50`} />
    </label> : null}
    <div data-seat-tick-curation-rows className="flex min-w-0 flex-col gap-1">
      {running ? <div data-seat-tick-curation-row="running" className="flex min-w-0 flex-col gap-0.5">
        <div className={`flex min-w-0 items-baseline gap-2 ${phone ? "min-h-6" : ""}`}>
          <span className="shrink-0 text-caption text-muted">{t(`seatTick.curation.${liveState}Label`)}</span>
          <span className="min-w-0 flex-1 break-words text-right text-ui text-primary">{t(`seatTick.curation.${liveState}Since`, { time: startedAt ?? t("seatTick.unknown") })}</span>
        </div>
        {launch && (launch.wait || launch.state === "unknown") ? <span role="status" data-seat-tick-curation-launch={launch.state} className={`break-words text-right text-caption ${launch.state === "unknown" ? "text-warning" : "text-secondary"}`}>{
          t(`seatTick.curation.wait.${launch.wait ?? "none"}`)}{running.detail ? ` ${running.detail}` : ""}</span> : null}
        {running.conversationId ? <div className="flex min-w-0 flex-wrap justify-end gap-x-3">
          <a data-seat-tick-curation-live-conversation href={"#c=" + encodeURIComponent(running.conversationId)} onClick={onOpened}
            className={`${LINK} text-ui ${phone ? "min-h-11" : "h-7"}`}>{t("seatTick.curation.conversation")}<ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden /></a>
        </div> : null}
      </div> : null}
      <div data-seat-tick-curation-row="last" className="flex min-w-0 flex-col gap-0.5">
        <div className={`flex min-w-0 items-baseline gap-2 ${phone ? "min-h-6" : ""}`}>
          <span className="shrink-0 text-caption text-muted">{t("seatTick.maintenance.row.last")}</span>
          <span className="min-w-0 flex-1 break-words text-right text-ui text-primary">{run
            ? t(run.outcome ? `seatTick.curation.outcome.${run.outcome}` : run.state === "partial" ? "seatTick.curation.partial" : run.state === "succeeded" ? "seatTick.maintenance.status.done" : "seatTick.maintenance.status.failed", { time: endedAt ?? t("seatTick.unknown") })
            : t(value.runsError ? "seatTick.unknown" : "seatTick.curation.never")}</span>
        </div>
        {counts ? <span data-seat-tick-curation-counts className="break-words text-right text-caption text-secondary">{counts}</span> : null}
        {failure ? <span role="status" className="break-words text-right text-caption text-warning">{failure}</span> : null}
        {run?.conversationId ? <div className="flex min-w-0 flex-wrap justify-end gap-x-3">
          <a data-seat-tick-curation-conversation href={"#c=" + encodeURIComponent(run.conversationId)} onClick={onOpened}
            className={`${LINK} text-ui ${phone ? "min-h-11" : "h-7"}`}>{t("seatTick.curation.conversation")}<ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden /></a>
        </div> : null}
      </div>
      <div data-seat-tick-curation-row="next" className={`flex min-w-0 items-baseline gap-2 ${phone ? "min-h-6" : ""}`}>
        <span className="shrink-0 text-caption text-muted">{t("seatTick.maintenance.row.next")}</span><span className="min-w-0 flex-1 break-words text-right text-ui text-primary">{next}</span>
      </div>
    </div>
    {value.runsError ? <p role="status" className="break-words text-caption text-warning">{
      /^curation (?:status|panel) read timed out$/.test(value.runsError) ? t("seatTick.curation.readTimeout") : value.runsError
    }</p> : null}
  </div>;
}

function SeatTickMaintenance({ maintenance, view, state, control, row, phone, onOpenedCard }: {
  project: string;
  maintenance: BoardMaintenanceAnswer;
  view: MaintenanceReading;
  state: SeatTickDraftState;
  control: string;
  row: string;
  phone: boolean;
  onOpenedCard?: (() => void) | undefined;
}) {
  const { t } = useLocale();
  const { maintenance: draft, setMaintenance: setDraft, runtime, maintainer } = state;
  const taskId = view.cardTaskId;
  const hasNeedYou = view.last.links.some((link) => link.kind === "card");

  return (
    <div data-seat-tick-maintenance={view.state} className="flex min-w-0 flex-col gap-2">
      <EnableRow row={row}>
        <Toggle
          on={draft.enabled}
          label={t(draft.enabled ? "seatTick.maintenance.disableAria" : "seatTick.maintenance.enableAria")}
          phone={phone}
          disabled={state.saving}
          attr={{ "data-seat-tick-maintenance-enabled": String(draft.enabled) }}
          onToggle={() => setDraft((previous) => ({ ...previous, enabled: !previous.enabled }))}
        />
      </EnableRow>

      {/* What the switch starts. The agent it runs on is the picker below:
          the current value of the `maintainer` role row. */}
      <p data-seat-tick-maintenance-about className="text-caption leading-4 text-secondary">{t("seatTick.maintenance.aboutNoAgent")}</p>

      {draft.enabled ? (
        <label className={`flex min-w-0 items-center gap-2 ${row}`}>
          <span className="min-w-0 flex-1 text-ui text-primary">{t("seatTick.maintenance.intervalLabel")}</span>
          <input
            type="number"
            min={maintenance.minIntervalHours}
            max={maintenance.maxIntervalHours}
            step={1}
            inputMode="numeric"
            data-seat-tick-maintenance-interval
            value={draft.hours}
            disabled={state.saving}
            placeholder={t("seatTick.maintenance.intervalPlaceholder", { hours: maintenance.defaultIntervalHours })}
            onChange={(event) => setDraft((previous) => ({ ...previous, hours: event.target.value }))}
            className={`${control} ${phone ? "w-24" : "w-20"} shrink-0 text-right tabular-nums disabled:opacity-50`}
          />
        </label>
      ) : null}

      {runtime && maintainer.choices.length > 0 ? (
        <AgentPicker runtime={runtime} maintainer={maintainer} state={state} phone={phone} />
      ) : maintainer.failed ? (
        <p role="status" data-seat-tick-agent-unreadable className="text-caption leading-4 text-warning">{t("seatTick.maintenance.agentUnreadable")}</p>
      ) : null}
      {state.antigravityPending ? (
        <AntigravityConfirm labels={[t("onboarding.agents.role.maintainer")]} onConfirm={state.confirmAntigravity} onCancel={state.keepStoredRuntime} />
      ) : null}
      {state.runtimeError ? (
        <p role="alert" data-seat-tick-agent-error className="rounded-control border border-danger/40 bg-danger/10 px-2 py-1.5 text-ui leading-4 text-danger">
          {state.runtimeError}
        </p>
      ) : null}

      <div data-seat-tick-maintenance-rows className="flex min-w-0 flex-col gap-1">
        <div data-seat-tick-maintenance-row="last" className="flex min-w-0 flex-col gap-0.5">
          <div className={`flex min-w-0 items-baseline gap-2 ${phone ? "min-h-6" : ""}`}>
            <span className="shrink-0 text-caption text-muted">{t("seatTick.maintenance.row.last")}</span>
            <span className="min-w-0 flex-1 break-words text-right text-ui text-primary">{view.last.text}</span>
          </div>
          {view.last.links.length > 0 ? (
            <div className="flex min-w-0 flex-wrap justify-end gap-x-3">
              {view.last.links.map((link) => (
                <button
                  key={link.kind}
                  type="button"
                  data-seat-tick-maintenance-link={link.kind}
                  onClick={() => {
                    if (link.kind === "card") openMaintenanceCard(link.taskId);
                    else if (link.kind === "accounts") requestAccountPanel(link.engine, "");
                    onOpenedCard?.();
                  }}
                  className={`${LINK} text-ui ${phone ? "min-h-11" : "h-7"}`}
                >
                  <span className="truncate">{link.text}</span>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div data-seat-tick-maintenance-row="next" className={`flex min-w-0 items-baseline gap-2 ${phone ? "min-h-6" : ""}`}>
          <span className="shrink-0 text-caption text-muted">{t("seatTick.maintenance.row.next")}</span>
          <span className="min-w-0 flex-1 break-words text-right text-ui text-primary">{view.next}</span>
        </div>
      </div>
      {view.warning ? (
        <p role="status" data-seat-tick-maintenance-unreadable className="text-caption leading-4 text-warning">{view.warning}</p>
      ) : null}
      {taskId && !hasNeedYou ? (
        <button
          type="button"
          data-seat-tick-maintenance-card
          onClick={() => {
            openMaintenanceCard(taskId);
            onOpenedCard?.();
          }}
          className={`${LINK} ${phone ? "min-h-11" : "h-7"} self-start text-ui`}
        >
          <span className="truncate">{t("seatTick.maintenance.openRun")}</span>
          <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

/** Arrow keys move the choice along a radio group, as a native group does;
    the group holds one tab stop, on its checked radio. */
function radioKeys<T extends string>(event: KeyboardEvent<HTMLElement>, values: readonly T[], current: T, choose: (value: T) => void) {
  const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
  if (!step || values.length === 0) return;
  event.preventDefault();
  const at = values.indexOf(current);
  const next = values[(at + step + values.length) % values.length];
  choose(next);
  const group = event.currentTarget.closest("[role=radiogroup]");
  requestAnimationFrame(() => group?.querySelector<HTMLElement>(`[role=radio][data-value="${CSS.escape(next)}"]`)?.focus());
}

/** Engine, model and effort of the maintainer, each offering only what the
    launch catalogue lists. A pick of an engine or a model moves the others to a
    combination that catalogue offers, so no invalid triple can be composed.

    The engine and the model are radio groups in the page's own flow, each
    choice with its mark: a native option cannot draw an icon, and a menu
    portalled out of the popover would close it on its first press. Effort is
    neither a model nor a provider and stays a select. The group's extra top
    margin puts more space above its «Agent» heading than below it, so the
    heading opens its group instead of floating between two. */
function AgentPicker({ runtime, maintainer, state, phone }: {
  runtime: MaintainerRuntime;
  maintainer: MaintainerRoleRead;
  state: SeatTickDraftState;
  phone: boolean;
}) {
  const { t } = useLocale();
  const models = offeredModels(maintainer.choices, runtime.engine, runtime.model);
  const efforts = models.find((model) => model.id === runtime.model)?.efforts ?? [];
  const engines = maintainer.choices.map((choice) => choice.engine);
  const markSize = phone ? 16 : 14;
  const chooseEngine = (engine: MaintainerRuntime["engine"]) => { if (engine !== runtime.engine) state.setRuntime(runtimeForEngine(maintainer.choices, runtime, engine)); };
  const chooseModel = (model: string) => { if (model !== runtime.model) state.setRuntime(runtimeForModel(maintainer.choices, runtime, model)); };
  const label = `${phone ? "text-body" : "text-ui"} text-primary`;
  return (
    <div data-seat-tick-agent className="mt-2 flex min-w-0 flex-col gap-2">
      <span className="text-label font-semibold text-secondary">{t("seatTick.maintenance.agentLabel")}</span>
      <div className="flex min-w-0 flex-col gap-1">
        <span id={`seat-tick-engine-${phone ? "mobile" : "desktop"}`} className="text-caption text-muted">{t("seatTick.maintenance.engineAria")}</span>
        <div
          role="radiogroup"
          data-seat-tick-agent-engine={runtime.engine}
          aria-labelledby={`seat-tick-engine-${phone ? "mobile" : "desktop"}`}
          className="flex min-w-0 flex-wrap gap-1"
        >
          {engines.map((engine) => {
            const checked = engine === runtime.engine;
            return (
              <button
                key={engine}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={checked ? 0 : -1}
                data-value={engine}
                data-seat-tick-agent-engine-option={engine}
                disabled={state.saving}
                onClick={() => chooseEngine(engine)}
                onKeyDown={(event) => radioKeys(event, engines, runtime.engine, chooseEngine)}
                className={`inline-flex ${phone ? "min-h-11 px-3" : "h-7 px-2"} min-w-0 items-center gap-1.5 rounded-control border ${label} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 ${
                  checked ? "border-accent bg-card font-semibold" : "border-border bg-sunken text-secondary hover:text-primary"}`}
              >
                <EngineMark engine={engine} size={markSize} />
                <span className="truncate">{engineWord(engine)}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span id={`seat-tick-model-${phone ? "mobile" : "desktop"}`} className="text-caption text-muted">{t("seatTick.maintenance.modelAria")}</span>
        <div
          role="radiogroup"
          data-seat-tick-agent-model={runtime.model}
          aria-labelledby={`seat-tick-model-${phone ? "mobile" : "desktop"}`}
          className="flex min-w-0 flex-col overflow-hidden rounded-control border border-border"
        >
          {models.map((model, index) => {
            const checked = model.id === runtime.model;
            return (
              <button
                key={model.id}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={checked ? 0 : -1}
                data-value={model.id}
                data-seat-tick-agent-model-option={model.id}
                disabled={state.saving}
                onClick={() => chooseModel(model.id)}
                onKeyDown={(event) => radioKeys(event, models.map((entry) => entry.id), runtime.model, chooseModel)}
                className={`flex ${phone ? "min-h-11 px-3" : "min-h-7 px-2"} w-full min-w-0 items-center gap-2 text-left ${label} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 disabled:opacity-50 ${
                  index > 0 ? "border-t border-border" : ""} ${checked ? "bg-sunken font-semibold" : "bg-card hover:bg-sunken"}`}
              >
                <ModelMark engine={runtime.engine} model={model.id} size={markSize} />
                <span className="min-w-0 flex-1 truncate">{model.label}</span>
                {checked ? <Check aria-hidden className="h-3.5 w-3.5 shrink-0 text-accent" /> : null}
              </button>
            );
          })}
        </div>
      </div>
      <label className={`flex min-w-0 items-center gap-2 ${phone ? "min-h-11" : "min-h-7"}`}>
        <span className="min-w-0 flex-1 text-caption text-muted">{t("seatTick.maintenance.effortAria")}</span>
        <Select
          roomy={phone}
          data-seat-tick-agent-effort
          value={runtime.effort}
          disabled={state.saving}
          onChange={(event) => state.setRuntime({ ...runtime, effort: event.target.value })}
          className={phone ? "h-11 w-40" : "w-32"}
        >
          {efforts.map((effort) => (
            <option key={effort} value={effort}>{effortTierLabel(t, effort)}</option>
          ))}
        </Select>
      </label>
    </div>
  );
}

/** The board's own task-open path: the event the call cards and the report log
    already send. It resolves the task by id among the project's tasks, so a
    done card that is off the board opens like any other. On the phone a screen
    pushed from a sheet takes the sheet's place. */
function openMaintenanceCard(taskId: string): void {
  window.dispatchEvent(new CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id: taskId } }));
}

const ACTORS = {
  gateway: "seatTick.actor.gateway",
  manager: "seatTick.actor.manager",
  legatus: "seatTick.actor.legatus",
  agent: "seatTick.actor.agent",
  unidentified: "seatTick.actor.unidentified",
} as const;

const noteAuthorKey = (author: SeatTickNoteLine["author"]): MessageKey => author?.kind === "legatus" ? "legatus.title"
  : author?.kind === "manager" ? "seatTick.instruction.seat"
  : noteWrittenByOperator(author) ? "seatTick.instruction.operator"
  : author?.kind === "agent" || author?.kind === "gateway" ? "seatTick.instruction.agent" : "seatTick.instruction.authorUnknown";
const NOTE_ORIGINS = { operator: "seatTick.note.origin.operator", decision: "seatTick.note.origin.decision", conclusion: "seatTick.note.origin.conclusion" } as const;

/** Takes one line out of the standing note at once: the click is the whole
    action, and no draft waits for Save. */
function RemoveNoteLine({ line, index, read, saving, phone, project }: {
  line: SeatTickNoteLine; index: number; read: SeatTickSettingsRead; saving: boolean; phone: boolean; project: string;
}) {
  const { t } = useSeatLocale(project);
  return (
    <button
      type="button"
      data-seat-tick-note-line-remove={index}
      aria-label={t("seatTick.note.removeAria", { text: line.text.trim().slice(0, 80) })}
      disabled={saving}
      onClick={() => { void read.save({ removeNoteLines: [{ index, text: line.text, at: line.at }] }); }}
      className={`inline-flex ${phone ? "min-h-11 min-w-11" : "h-7"} shrink-0 items-center justify-center rounded-control px-1 font-sans text-ui font-semibold text-secondary hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50`}
    >
      {t("seatTick.instruction.remove")}
    </button>
  );
}

const CONCLUSIONS_SHOWN = 3;

/** What seats and agents wrote into the standing note on their own authority
    (#5047), newest first: the seat obeys these lines and nobody ordered them. */
function SeatTickConclusions({ project, record, read, saving, now, locale, phone }: {
  project: string; record: SeatTickSettingsAnswer; read: SeatTickSettingsRead; saving: boolean; now: number; locale: string; phone: boolean;
}) {
  const { t } = useSeatLocale(project);
  const [all, setAll] = useState(false);
  const lines = seatTickNoteConclusions(record.settings)
    .sort((a, b) => (Date.parse(b.at ?? "") || 0) - (Date.parse(a.at ?? "") || 0) || b.index - a.index);
  if (!lines.length) return null;
  const shown = all ? lines : lines.slice(0, CONCLUSIONS_SHOWN);
  return (
    <div data-seat-tick-conclusions={lines.length} className="flex min-w-0 flex-col gap-1.5">
      <p className="text-ui text-primary">{t("seatTick.note.conclusionsHead")}</p>
      <p className="text-caption leading-4 text-muted">{t("seatTick.note.conclusionsHint")}</p>
      <ul className="flex min-w-0 flex-col gap-2 text-ui">
        {shown.map(line => (
          <li key={line.index} data-seat-tick-conclusion className="flex min-w-0 items-start gap-2">
            <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${phone ? "pt-3.5" : "pt-1.5"}`}>
              <p className="min-w-0 break-words text-caption leading-4 text-muted">
                <span>{t(noteAuthorKey(line.author))}</span>
                {"\u00A0· "}
                {line.at ? <time dateTime={line.at}>{seatTickLocalTime(line.at, now, locale) ?? line.at}</time> : t("seatTick.instruction.dateUnknown")}
              </p>
              <p className="line-clamp-6 whitespace-pre-wrap break-words text-primary">{line.text}</p>
            </div>
            <RemoveNoteLine line={line} index={line.index} read={read} saving={saving} phone={phone} project={project} />
          </li>
        ))}
      </ul>
      {!all && lines.length > CONCLUSIONS_SHOWN ? (
        <button
          type="button"
          data-seat-tick-conclusions-all
          onClick={() => setAll(true)}
          className={`inline-flex ${phone ? "min-h-11" : "h-7"} items-center self-start rounded-control px-1 text-ui font-semibold text-secondary hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40`}
        >
          {t("seatTick.note.showAll", { count: lines.length })}
        </button>
      ) : null}
    </div>
  );
}

/** The whole note, each run of lines under where it came from. */
function SeatTickNoteText({ project, record, read, saving, now, locale, phone }: {
  project: string; record: SeatTickSettingsAnswer; read: SeatTickSettingsRead; saving: boolean; now: number; locale: string; phone: boolean;
}) {
  const { t } = useSeatLocale(project);
  const lines = seatTickNoteLines(record.settings);
  const label = (line: SeatTickNoteLine) => [
    t(line.origin ? NOTE_ORIGINS[line.origin] : "seatTick.note.origin.unknown"),
    ...(line.author ? [t(noteAuthorKey(line.author))] : []),
    ...(line.at ? [seatTickLocalTime(line.at, now, locale) ?? line.at] : []),
    ...(line.source ? [line.source] : []),
  ].join("\u00A0· ");
  const labels = lines.map(line => line.text.trim() ? label(line) : null);
  return (
    <div data-seat-tick-note className="max-h-60 min-w-0 overflow-auto rounded-control border border-border bg-sunken p-2 font-mono text-caption leading-4 text-secondary">
      {lines.map((line, index) => labels[index] === null ? null : (
        <div key={index} className="min-w-0">
          {labels[index] !== labels.slice(0, index).findLast(entry => entry !== null) ? (
            <p data-seat-tick-note-origin className="pt-1 font-sans font-semibold text-muted">{labels[index]}</p>
          ) : null}
          <div data-seat-tick-note-line className="flex min-w-0 items-start gap-2">
            <p className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${phone ? "py-3.5" : "py-1.5"}`}>{line.text}</p>
            <RemoveNoteLine line={line} index={index} read={read} saving={saving} phone={phone} project={project} />
          </div>
        </div>
      ))}
    </div>
  );
}

function SeatTickDetails({ project, record, read, saving, autonomy, lastDelivery, now, locale, phone }: {
  project: string;
  record: SeatTickSettingsAnswer;
  read: SeatTickSettingsRead;
  saving: boolean;
  autonomy: AutonomyView;
  lastDelivery: string;
  now: number;
  locale: string;
  phone: boolean;
}) {
  const { t } = useSeatLocale(project);
  const setBy = record.settings.setBy;
  const stamp = seatTickLocalTime(record.settings.updatedAt, now, locale);
  const prompt = record.settings.monitorPrompt;
  return (
    <div data-seat-tick-details className="min-w-0">
      <div className="flex min-w-0 flex-col gap-2">
        <TurboSwitchDetails answer={record.turbo} />
        <p data-seat-tick-last-delivery className="min-w-0 break-words text-caption leading-4 text-muted">
          {t("seatTick.lastDeliveryLine", { value: lastDelivery })}
        </p>
        {record.cardText ? (
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-caption font-semibold text-muted">{t("seatTick.cardHead")}</p>
            <pre className="max-h-40 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-control border border-border bg-sunken p-2 font-mono text-caption leading-4 text-secondary">{record.cardText}</pre>
          </div>
        ) : (
          <p className="text-caption leading-4 text-muted">{t("seatTick.cardNone")}</p>
        )}
        <p className="min-w-0 break-words text-caption leading-4 text-muted">
          {setBy
            ? t("seatTick.setBy", {
              who: t(ACTORS[setBy.kind]),
              at: stamp ?? t("seatTick.unknown"),
              conversation: setBy.conversationId ?? t("seatTick.noConversation"),
            })
            : t("seatTick.setByNobody")}
        </p>
        {record.autoRotate?.setBy ? <p data-seat-tick-auto-rotate-set-by className="min-w-0 break-words text-caption leading-4 text-muted">
          {t("seatTick.autoRotate.setBy", { who: t(ACTORS[record.autoRotate.setBy.kind]), at: seatTickLocalTime(record.autoRotate.updatedAt, now, locale) ?? t("seatTick.unknown"),
            why: record.autoRotate.why ? `: «${record.autoRotate.why}»` : "" })}
        </p> : null}
        {autonomy.state !== "off" ? <p data-seat-tick-autonomy-set-by className="min-w-0 break-words text-caption leading-4 text-muted">
          {t("seatTick.autonomy.setBy", { who: t(ACTORS[autonomy.episode?.setBy.kind ?? "gateway"]), time: seatTickLocalTime(autonomy.episode?.updatedAt ?? null, now, locale) ?? t("seatTick.unknown") })}
        </p> : null}
        {[...(record.settings.autonomyHistory ?? []), ...(record.settings.autonomy ? [record.settings.autonomy] : [])].some(episode => episode.decisions.length > 0) ? <div data-seat-tick-autonomy-log className="flex min-w-0 flex-col gap-2">
          <p className="text-caption font-semibold text-muted">{t("seatTick.autonomy.decisions")}</p>
          {[...(record.settings.autonomyHistory ?? []), ...(record.settings.autonomy ? [record.settings.autonomy] : [])].flatMap(episode => episode.decisions.map(decision => <div key={`${episode.startedAt}:${decision.id}`} className="min-w-0 break-words text-caption leading-4 text-secondary">
            <p className="font-semibold text-primary">{decision.decision}</p>{decision.reviewState ? <p className="font-medium text-secondary">{t(`seatTick.autonomy.review.${decision.reviewState}`)}</p> : null}<p>{decision.why}</p><p><span className="font-semibold text-primary">{t("seatTick.autonomy.undo")}:</span> {decision.undo}</p>
          </div>))}
        </div> : null}
        {prompt ? (
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-caption font-semibold text-muted">{t("seatTick.promptHead", { chars: record.monitorPromptLength })}</p>
            {/* The agents' record (#1280): the operator takes a line out of it
                and never rewrites one from the browser. */}
            <SeatTickNoteText project={project} record={record} read={read} saving={saving} now={now} locale={locale} phone={phone} />
          </div>
        ) : (
          <p className="text-caption leading-4 text-muted">{t("seatTick.promptNone")}</p>
        )}
        {record.lastRun ? (
          <p className="min-w-0 break-words text-caption leading-4 text-muted">
            {t("seatTick.lastRun", {
              verdict: record.lastRun.verdict,
              age: seatTickAge(record.lastRun.at, now, t) ?? t("seatTick.unknown"),
              detail: record.lastRun.detail ?? t("seatTick.none"),
            })}
          </p>
        ) : null}
        {/* Why a store could not be read, in its own words. It lands here
            because a filesystem error names the path it failed on. */}
        {record.stateError ? (
          <p data-seat-tick-state-error className="min-w-0 break-words text-caption leading-4 text-warning">
            {t("seatTick.stateErrorDetail", { error: record.stateError })}
          </p>
        ) : null}
        {record.journalError ? (
          <p data-seat-tick-journal-error className="min-w-0 break-words text-caption leading-4 text-warning">
            {t("seatTick.journalErrorDetail", { error: record.journalError })}
          </p>
        ) : null}
        <a
          href={`/api/monitor/seat-tick?project=${encodeURIComponent(record.project)}`}
          target="_blank"
          rel="noreferrer"
          data-seat-tick-diagnostics
          className={`inline-flex ${phone ? "min-h-11" : ""} items-center text-ui font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40`}
        >
          {t("seatTick.diagnostics")}
        </a>
      </div>
    </div>
  );
}
