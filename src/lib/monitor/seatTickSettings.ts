import { isLegatusProject } from "@/lib/projects/serviceProject";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { existingTeamStore } from "@/lib/team/store";
import { canonicalOrchestratorProject, orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { textLengthError } from "@/lib/textLimits";
import { normalizeMaintenanceWindow, type MaintenanceWindow } from "@/lib/boardMaintenance/window";
import { changeRelease, normalizeRelease, type ReleaseSetting, type ReleaseSettingChange } from "@/lib/release/settings";
import fs from "node:fs";
import { autonomyActive, changeAutonomy, endedAutonomy, type AutonomySetting, type AutonomyChange, type AutonomyDecisionInput } from "./autonomy";
import { changeTurbo, endedTurbo, projectTurboAutonomy, syncTurboAutonomy, turboBelongsToProject, upsertTurboSwitches, TURBO_HISTORY_LIMIT, type TurboChange, type TurboChangeContext, type TurboSetting } from "./turbo";

import { statePath } from "@/lib/configDir";
import { ROTATION_THRESHOLD_FRACTION } from "@/lib/orchestrator/contextPolicy";
import { applyLineEdits, type LineEdits, type LineTarget } from "@/lib/lineEdits";
import type { Database } from "bun:sqlite";
import { legacyDatabasePath, type LegacyImportHooks, type LegacyImportOutcome } from "@/lib/state/legacyImport";
import { LegacyDocumentStore } from "@/lib/state/legacyDocumentStore";

import { noteWrittenByOperator, removeSeatTickNoteLines, replaceSeatTickNote, SEAT_TICK_NOTE_ORIGINS, SEAT_TICK_NOTE_SOURCE_LIMIT, seatTickNoteLines, storedSeatTickNoteLines, type SeatTickNoteLine, type SeatTickNoteLineRemoval, type SeatTickNoteOrigin } from "./seatTickNote";
import { seatMayInheritInstruction, hasUnknownAuthor, previewSeatTickInstructions, seatTickInstructionLines, type SeatNoteRemoval, type SeatTickInstructionLine } from "./seatTickInstructions";

import { redactMonitorText } from "./redact";

/**
 * Per-project seat tick settings (issue #1275).
 *
 * The tick arms a loop the seat could not reach. It was forbidden from
 * scheduling itself — correctly, because a session-scheduled monitor dies with
 * its session — and there was no lever anywhere to quiet, slow or stop the loop
 * the Viewer armed instead. A seat that had correctly concluded "there is
 * nothing here for me and the reason will still hold next hour" (see #1274,
 * where an undeletable draft woke a seat hourly for fourteen hours) had no way
 * to say so, and only the operator could intervene by hand.
 *
 * Three properties this file exists to keep:
 *
 * - **Nothing has to be configured for the tick to work.** A project with no
 *   row here reads {@link defaultSeatTickSettings} and behaves exactly as it
 *   did before this existed: enabled, on the default wake interval. "Works out
 *   of the box" was never a reason to deny anyone the controls.
 * - **The controls are real.** Off is off, for as long as the caller says —
 *   indefinitely, if that is the decision. An expiry is offered because it is
 *   convenient for whoever reads the board later, never as a leash that turns
 *   the tick back on under a seat that did not ask for it.
 * - **Every change is attributed.** Who changed which project's tick, in their
 *   own words, is recorded on the row, shown on the board and journaled. A
 *   change to another project's tick is allowed and is not hidden: attribution
 *   is the answer here, not a prohibition.
 *
 * The row also carries two standing instruction fields: the panel's text
 * (reason), delivered in full on every wake and shown as the cadence-change
 * explanation on the board, and the seat's own monitorPrompt (#1280).
 * Both survive schedule reset and expiry until explicitly cleared.
 */

export const SEAT_TICK_SETTINGS_SCHEMA_VERSION = 1;

/** Bound on the stored reason. Long enough for a real sentence, short enough
    that a board card stays a card. */
const REASON_LIMIT = 500;

/**
 * Bound on the agent-authored monitor prompt (#1280, widened by #1450).
 *
 * Wide enough to hold a working state note — a lane list, the traps, the next
 * step — because that is what an orchestrator seat actually writes here. A
 * prompt over the limit is REFUSED by {@link applySeatTickSettingsChange},
 * never cut: the first version of this cap sliced silently at a thousand
 * characters and a seat lost the tail of every note for hours without one
 * reply saying so. The wake keeps its own 4,000-character bound and shows a
 * marked preview of a long note; the full text is always the record.
 */
export const SEAT_TICK_PROMPT_LIMIT = 16_000;

/**
 * Ceiling on an explicit wake interval, in minutes: one year.
 *
 * It is not a policy limit on how quiet a project may be — `enabled: false` is
 * the indefinite off switch and nothing bounds it. It is what keeps a stored
 * number a number, so a typo cannot write an interval no clock can express.
 */
const LEGATUS_DEFAULT_WAKE_INTERVAL_MS = 30 * 60_000;
const LEGATUS_MIN_WAKE_INTERVAL_MINUTES = 5;
const LEGATUS_SCHEDULE_HISTORY_LIMIT = 50;

export const SEAT_TICK_MAX_WAKE_INTERVAL_MINUTES = 365 * 24 * 60;

/** Who changed a project's tick. Server-derived; never a caller's claim. */
export function legatusSettingsActor(conversationId: string | null): SeatTickSettingsActor | null {
  const seat = currentLegatusSeat(conversationId);
  return seat ? { kind: "legatus", conversationId, project: seat.project, seatEpoch: seat.seatEpoch } : null;
}

export function seatTickSettingsActorCanReach(actor: SeatTickSettingsActor, project: string): boolean {
  if (actor.kind !== "legatus") return true;
  const seat = currentLegatusSeat(actor.conversationId);
  if (!seat || seat.project !== actor.project || seat.seatEpoch !== actor.seatEpoch) return false;
  if (project === seat.project) return !seat.workspace || existingTeamStore()?.member(seat.workspace.memberId)?.status === "active";
  return legatusSeatProjectAccess(seat)(project);
}

export interface SeatTickSettingsActor {
  /** `manager` is a designated seat, `gateway` the operator's own session,
      `agent` any other identified session, `unidentified` a caller no evidence
      named. */
  kind: "manager" | "legatus" | "agent" | "gateway" | "unidentified";
  conversationId: string | null;
  /** The actor's own canonical project, when one is known — so a change made
      to another project's tick reads as exactly that. */
  project: string | null;
  seatEpoch: number | null;
  /** The seat's parallel self that made the change under the seat's id
      (docs/design/ghost-seat.md §4 rule 2); absent for anyone else. */
  via?: { deputy: string };
}

export interface BoardMaintenanceSetting {
  window?: MaintenanceWindow | null;
  enabled: boolean;
  intervalHours: number;
  updatedAt: string;
  setBy: SeatTickSettingsActor;
}
export const AUTO_ROTATE_DEFAULT_PERCENT = Math.round(ROTATION_THRESHOLD_FRACTION * 100);
/** With auto-rotation on, a seat conversation older than this rotates at its next idle moment. */
export const AUTO_ROTATE_DEFAULT_AGE_HOURS = 6;
export const AUTO_ROTATE_MAX_AGE_HOURS = 168;
export interface AutoRotateSetting {
  enabled: boolean;
  thresholdPercent: number;
  /** Rotate once the seat conversation is older than this many hours; 0 turns
      the age rule off. Absent means the default. */
  maxAgeHours?: number;
  updatedAt: string;
  setBy: SeatTickSettingsActor;
  why: string | null;
}
interface LegatusScheduleChange {
  at: string;
  by: SeatTickSettingsActor;
  enabled: boolean;
  wakeIntervalMinutes: number | null;
  why: string | null;
}

export interface SeatTickSettings {
  legatusScheduleHistory?: LegatusScheduleChange[];
  autonomy?: AutonomySetting | null;
  autonomyHistory?: AutonomySetting[];
  /** Turbo mode (docs/design/turbo-mode.md), optionally timed by a full-autonomy episode. */
  turbo?: TurboSetting | null;
  turboHistory?: TurboSetting[];
  release?: ReleaseSetting | null;
  autoRotate?: AutoRotateSetting | null;
  /** Absent is the default (on); null is a stored record that could not be
      read, which stays off until someone sets it again. */
  maintenance?: BoardMaintenanceSetting | null;
  curation?: BoardMaintenanceSetting | null;
  project: string;
  /** Whether the Viewer ticks this project at all. */
  enabled: boolean;
  /** Minutes between two wakes for this project; null keeps the default. */
  wakeIntervalMinutes: number | null;
  /** Panel instructions for every wake, also the board cadence explanation. */
  reason: string | null;
  instructionLines?: SeatTickInstructionLine[];
  instructionsReviewedAt?: string | null;
  /**
   * The seat's own additional prompt for its monitor (#1280): what it wants
   * every later wake to look at, in its own words.
   *
   * Null is not a state anything has to explain — it is the wake exactly as it
   * was before this field existed.
   */
  monitorPrompt: string | null;
  /** Who wrote each line of the note, when and on what ground (#5047);
      `monitorPrompt` stays the note itself. */
  monitorPromptLines?: SeatTickNoteLine[];
  /** When the setting lapses back to the default. Null means it stands until
      someone changes it. */
  until: string | null;
  updatedAt: string | null;
  setBy: SeatTickSettingsActor | null;
}

/** The settings as one check should read them: the record with its expiry
    already applied. */
export interface EffectiveSeatTickSettings {
  autonomy?: AutonomySetting | null;
  autonomyHistory?: AutonomySetting[];
  turbo?: TurboSetting | null;
  turboHistory?: TurboSetting[];
  release?: ReleaseSetting | null;
  autoRotate?: AutoRotateSetting | null;
  maintenance: { enabled: boolean; intervalHours: number; intervalMs: number; window?: MaintenanceWindow | null };
  maintenanceSetting?: BoardMaintenanceSetting | null;
  curation?: { enabled: boolean; intervalHours: number; intervalMs: number };
  curationSetting?: BoardMaintenanceSetting | null;
  enabled: boolean;
  wakeIntervalMs: number;
  reason: string | null;
  instructionLines?: SeatTickInstructionLine[];
  instructionsReviewedAt?: string | null;
  /**
   * The agent-authored prompt this project's wakes carry, or null (#1280).
   *
   * Read off the row on both sides of the default, alongside the instructions: it
   * changes what a wake SAYS and never whether or when one is sent, so it is
   * owed identically to a project on the default tick and to one that has
   * quieted itself.
   */
  monitorPrompt: string | null;
  monitorPromptLines?: SeatTickNoteLine[];
  until: string | null;
  /** When the record this reading came from was written; null when nothing
      ever wrote one. It is what the board card is stamped with, so the card's
      text changes when the SETTING changes rather than at every check. */
  updatedAt: string | null;
  /** True while nothing departs from the defaults — nothing was ever set, or
      what was set has lapsed. */
  isDefault: boolean;
  /** Whether anyone has ever written this project's row. A project that never
      has costs the board nothing: there is no card to raise and none to
      resolve, so a check for it does exactly what it did before #1275. */
  configured: boolean;
  /** True when an expiry passed and this reading is the default again; the
      controller persists the reversion when it sees it. */
  lapsed: boolean;
  setBy: SeatTickSettingsActor | null;
  legatusScheduleHistory?: LegatusScheduleChange[];
}

export interface SeatTickSettingsChange {
  autonomy?: AutonomyChange;
  turbo?: TurboChange;
  autonomyDecision?: AutonomyDecisionInput;
  release?: ReleaseSettingChange;
  autoRotate?: { enabled?: boolean; thresholdPercent?: number | string | null; maxAgeHours?: number | string | null; why?: string | null };
  maintenance?: { enabled?: boolean; intervalHours?: number | string | null; window?: MaintenanceWindow | null };
  curation?: { enabled?: boolean; intervalHours?: number | string | null };
  enabled?: boolean;
  /** `null` restores the default interval. */
  wakeIntervalMinutes?: number | null;
  /** Replace the server-identified author’s block, including inherited lines
      for the current designated seat; null removes the same block. */
  reason?: string | null;
  /** Alone, remove the lines with no known author. With `reason`, those lines
      are the operator's own older text and belong to the block the reason
      replaces: an unchanged line keeps its entry. Route authorization is
      operator-only. */
  clearUnknownInstructions?: boolean;
  /** Replace all non-operator lines together with a required operator replacement. */
  replaceOtherInstructions?: boolean;
  /** Seat notes the operator removes, each named by its stored index, text
      and date; any mismatch refuses the change. Route authorization is
      operator-only. */
  removeSeatNotes?: SeatNoteRemoval[];
  /** The seat's own additional prompt for its monitor; `null` clears it. */
  monitorPrompt?: string | null;
  /** What the lines this note write adds or changes rest on. A seat or an
      agent that names nothing records its own conclusion; an order of the
      operator or a decision has to name its source. */
  noteOrigin?: SeatTickNoteOrigin;
  noteSource?: string;
  /** Note lines the operator removes, each named by its stored index, text and
      date; any mismatch refuses the change. Route authorization is operator-only. */
  removeNoteLines?: SeatTickNoteLineRemoval[];
  /** ISO instant, or `null` for "until someone changes it". */
  until?: string | null;
}

export function seatTickSettingsPath(): string {
  return process.env.LLV_SEAT_TICK_SETTINGS_FILE?.trim() || statePath("seat-tick-settings.json");
}

export function defaultSeatTickSettings(project: string): SeatTickSettings {
  return { project, enabled: true, wakeIntervalMinutes: null, reason: null, monitorPrompt: null, until: null, updatedAt: null, setBy: null };
}

/**
 * Whether a record says anything about the SCHEDULE that the default does not.
 *
 * The instruction fields change what a wake says and stand independently of
 * the schedule. A project carrying only instructions remains on the default
 * cadence, with no cadence-change card; resetting the schedule preserves them.
 */
export function seatTickSettingsAreDefault(settings: SeatTickSettings): boolean {
  return settings.enabled && settings.wakeIntervalMinutes === null;
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function normalizeActor(value: unknown): SeatTickSettingsActor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const kind = raw.kind;
  if (kind !== "manager" && kind !== "legatus" && kind !== "agent" && kind !== "gateway" && kind !== "unidentified") return null;
  return {
    kind,
    conversationId: typeof raw.conversationId === "string" && raw.conversationId ? raw.conversationId.slice(0, 200) : null,
    project: typeof raw.project === "string" && raw.project ? raw.project.slice(0, 200) : null,
    seatEpoch: typeof raw.seatEpoch === "number" && Number.isSafeInteger(raw.seatEpoch) ? raw.seatEpoch : null,
    ...deputyVia(raw.via),
  };
}

function deputyVia(value: unknown): { via?: { deputy: string } } {
  const deputy = value && typeof value === "object" ? (value as { deputy?: unknown }).deputy : undefined;
  return typeof deputy === "string" && deputy ? { via: { deputy: deputy.slice(0, 200) } } : {};
}

function normalizeInterval(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(SEAT_TICK_MAX_WAKE_INTERVAL_MINUTES, value);
}

function normalizeMaintenance(value: unknown, withWindow = false): BoardMaintenanceSetting | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Partial<BoardMaintenanceSetting>;
  const actor = normalizeActor(r.setBy);
  const window = withWindow ? normalizeMaintenanceWindow(r.window) : null;
  if (withWindow && r.window != null && !window) return null;
  return typeof r.enabled === "boolean" && Number.isInteger(r.intervalHours) && r.intervalHours! >= 1 && r.intervalHours! <= 168 && isoOrNull(r.updatedAt) && actor
    ? { enabled: r.enabled, intervalHours: r.intervalHours!, ...(withWindow && r.window !== undefined ? { window } : {}), updatedAt: r.updatedAt!, setBy: actor } : null;
}

function normalizeRow(project: string, value: unknown): SeatTickSettings {
  const empty = defaultSeatTickSettings(project);
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  const raw = value as Record<string, unknown>;
  const turbo = normalizeTurbo(raw.turbo, project);
  return withInstructionLines(mapTurboEpisodes({
    project,
    ...(Array.isArray(raw.legatusScheduleHistory) ? { legatusScheduleHistory: raw.legatusScheduleHistory.slice(-LEGATUS_SCHEDULE_HISTORY_LIMIT).flatMap(entry => {
      const by = normalizeActor(entry?.by);
      const at = isoOrNull(entry?.at);
      return at && by?.kind === "legatus" && typeof entry.enabled === "boolean"
        ? [{ at, by, enabled: entry.enabled, wakeIntervalMinutes: normalizeInterval(entry.wakeIntervalMinutes),
          why: typeof entry.why === "string" ? entry.why.slice(0, REASON_LIMIT) : null }] : [];
    }) } : {}),
    ...(normalizeAutonomy(raw.autonomy) ? { autonomy: normalizeAutonomy(raw.autonomy) } : {}),
    ...(Array.isArray(raw.autonomyHistory) ? { autonomyHistory: raw.autonomyHistory.map(normalizeAutonomy).filter((entry): entry is AutonomySetting => entry !== null) } : {}),
    ...(turbo ? { turbo } : {}),
    ...(Array.isArray(raw.turboHistory) ? { turboHistory: raw.turboHistory.map(entry => normalizeTurbo(entry, project)).filter((entry): entry is TurboSetting => entry !== null).slice(-TURBO_HISTORY_LIMIT) } : {}),
    ...(normalizeRelease(raw.release) ? { release: normalizeRelease(raw.release) } : {}),
    ...(normalizeAutoRotate(raw.autoRotate) ? { autoRotate: normalizeAutoRotate(raw.autoRotate) } : {}),
    ...(normalizeMaintenance(raw.curation) ? { curation: normalizeMaintenance(raw.curation) } : {}),
    ...(raw.maintenance != null ? { maintenance: normalizeMaintenance(raw.maintenance, true) } : {}),
    enabled: raw.enabled !== false,
    wakeIntervalMinutes: normalizeInterval(raw.wakeIntervalMinutes),
    reason: typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.slice(0, REASON_LIMIT) : null,
    /* Preserve stored notes written under an older or wider limit.
       The writer refuses new overages while the caller can correct them. */
    monitorPrompt: typeof raw.monitorPrompt === "string" && raw.monitorPrompt.trim()
      ? raw.monitorPrompt
      : null,
    until: isoOrNull(raw.until),
    ...(isoOrNull(raw.instructionsReviewedAt) ? { instructionsReviewedAt: isoOrNull(raw.instructionsReviewedAt) } : {}),
    updatedAt: isoOrNull(raw.updatedAt),
    setBy: normalizeActor(raw.setBy),
    ...(Array.isArray(raw.instructionLines) ? { instructionLines: raw.instructionLines as SeatTickInstructionLine[] } : {}),
    ...(Array.isArray(raw.monitorPromptLines) ? { monitorPromptLines: raw.monitorPromptLines as SeatTickNoteLine[] } : {}),
  }, decodeTurboAuthority));
}

function withInstructionLines(settings: SeatTickSettings): SeatTickSettings {
  const { instructionLines, monitorPromptLines, ...rest } = settings;
  return { ...rest, ...(settings.reason || instructionLines ? { instructionLines: seatTickInstructionLines(settings) } : {}),
    ...(monitorPromptLines ? storedSeatTickNoteLines(settings) : {}) };
}

function normalizeAutonomy(value: unknown): AutonomySetting | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as AutonomySetting;
  const actor = normalizeActor(raw.setBy);
  if (!actor || typeof raw.enabled !== "boolean" || !isoOrNull(raw.startedAt) || !isoOrNull(raw.updatedAt)
    || (raw.until !== null && !isoOrNull(raw.until))) return null;
  // Legacy/imported actor claims cannot carry an invention grant.
  return { ...raw, proactive: { enabled: false }, setBy: actor, decisions: Array.isArray(raw.decisions) ? raw.decisions : [] };
}

/** A row written by a newer or older release still loads; a malformed one reads as off. */
function normalizeTurbo(value: unknown, project: string): TurboSetting | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as TurboSetting;
  const actor = normalizeActor(raw.setBy);
  if (!actor || typeof raw.enabled !== "boolean" || !isoOrNull(raw.startedAt) || !isoOrNull(raw.updatedAt)
    || (raw.until !== null && !isoOrNull(raw.until)) || !turboBelongsToProject(raw, project)) return null;
  const credits = raw.credits && typeof raw.credits === "object" && typeof raw.credits.approved === "boolean" && Array.isArray(raw.credits.accounts)
    ? { ...raw.credits, accounts: raw.credits.accounts.filter((id): id is string => typeof id === "string"), withdrawnBy: raw.credits.withdrawnBy ? normalizeActor(raw.credits.withdrawnBy) : null }
    : { approved: false, accounts: [], approvedAt: null, withdrawnAt: null, withdrawnBy: null, withdrawnWhy: null };
  return { ...raw, setBy: actor, credits, plan: Array.isArray(raw.plan) ? raw.plan : [],
    switches: Array.isArray(raw.switches) ? upsertTurboSwitches([], raw.switches.filter(row => row && typeof row === "object" && typeof row.conversationId === "string")) : [] };
}

/** The age limit in hours a stored setting gives; 0 means the age rule is off. */
export function autoRotateMaxAgeHours(setting: Pick<AutoRotateSetting, "maxAgeHours"> | null | undefined): number {
  return setting?.maxAgeHours ?? AUTO_ROTATE_DEFAULT_AGE_HOURS;
}

function normalizeAutoRotate(value: unknown): AutoRotateSetting | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Partial<AutoRotateSetting>;
  const actor = normalizeActor(r.setBy);
  const age = r.maxAgeHours;
  return typeof r.enabled === "boolean" && Number.isInteger(r.thresholdPercent)
    && r.thresholdPercent! >= 50 && r.thresholdPercent! <= 90 && isoOrNull(r.updatedAt) && actor
    ? { enabled: r.enabled, thresholdPercent: r.thresholdPercent!,
      ...(Number.isInteger(age) && age! >= 0 && age! <= AUTO_ROTATE_MAX_AGE_HOURS ? { maxAgeHours: age } : {}),
      updatedAt: r.updatedAt!, setBy: actor,
      why: typeof r.why === "string" ? redactMonitorText(r.why).trim().slice(0, 200) || null : null } : null;
}

interface SeatTickSettingsFile {
  version: number;
  projects: Record<string, SeatTickSettings>;
}

function emptySettingsFile(): SeatTickSettingsFile {
  return { version: SEAT_TICK_SETTINGS_SCHEMA_VERSION, projects: {} };
}

function parseSettingsBody(parsed: unknown): SeatTickSettingsFile {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptySettingsFile();
  const projects = ((parsed as Partial<SeatTickSettingsFile>).projects ?? {}) as Record<string, unknown>;
  return {
    version: SEAT_TICK_SETTINGS_SCHEMA_VERSION,
    projects: Object.fromEntries(Object.entries(projects).map(([project, row]) => [project, normalizeRow(project, row)])),
  };
}

/** `seat-tick-settings.json` as the store read it before #1870, for a release
    that may not import yet. */
function readLegacySettingsFile(filePath: string): SeatTickSettingsFile {
  try {
    return parseSettingsBody(JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown);
  } catch {
    /* An unreadable settings file reads as "nothing is configured", which is
       the tick as it shipped. Failing the check instead would let one corrupt
       row stop every project's seat from ever being woken again. This covers
       the legacy file only: a read of the SQLite collection that finds it busy
       throws the store's busy error, as the board and task reads the tick
       makes already do, and the tick's per-project handling bounds it. */
    return emptySettingsFile();
  }
}

const projectKey = (project: string) => `p:${project}`;

type StoredTurboSetting = TurboSetting & {
  authority?: { approved: boolean; updatedAt: string };
};

/** Older readers see linked Turbo and separately capped credit approvals as off.
 * Keep the episode ID and switch ledger visible so they can restore live tiers. */
function encodeTurboAuthority(turbo: TurboSetting): StoredTurboSetting {
  const linked = turbo.autonomyEpisode !== undefined;
  if (!linked && (!turbo.credits.approved || turbo.credits.until === undefined)) return turbo;
  return { ...turbo, enabled: !linked && turbo.enabled, credits: { ...turbo.credits, approved: false },
    ...(turbo.enabled ? { authority: { approved: turbo.credits.approved, updatedAt: turbo.updatedAt } } : {}) };
}

function decodeTurboAuthority(stored: StoredTurboSetting): TurboSetting {
  if (!stored.authority) return stored;
  const { authority, ...turbo } = stored;
  // A legacy edit or tier return can end this grant. A new enable has its own ID.
  if (authority.updatedAt !== turbo.updatedAt || turbo.endedAt !== null || turbo.noticeOff || turbo.revertedAt) return turbo;
  return { ...turbo, enabled: true, credits: { ...turbo.credits, approved: authority.approved === true } };
}

function mapTurboEpisodes(row: SeatTickSettings, convert: (turbo: TurboSetting) => TurboSetting): SeatTickSettings {
  if (!row.turbo && !row.turboHistory?.length) return row;
  return { ...row, ...(row.turbo ? { turbo: convert(row.turbo) } : {}),
    ...(row.turboHistory?.length ? { turboHistory: row.turboHistory.map(convert) } : {}) };
}

/**
 * The settings in `state.sqlite` (#1870 slice 5): one `p:<project>` row per
 * configured project. File and SQLite reads project the same settings revision.
 */
// Account selection can reach this module while the state-store graph loads.
// Construct only on first access, after that graph has finished initializing.
let cachedSettingsStore: LegacyDocumentStore<SeatTickSettingsFile> | undefined;
function settingsStore(): LegacyDocumentStore<SeatTickSettingsFile> {
  return cachedSettingsStore ??= new LegacyDocumentStore<SeatTickSettingsFile>({
    collection: "seat_tick_settings",
    migrationId: "seat-tick-settings-json-v1",
    busyMessage: "seat tick settings are busy",
    parse: parseSettingsBody,
    toRows: (file) => Object.entries(file.projects).map(([project, row]) => ({ key: projectKey(project), value: mapTurboEpisodes(row, encodeTurboAuthority) })),
    fromRows: (rows) => ({
      version: SEAT_TICK_SETTINGS_SCHEMA_VERSION,
      projects: Object.fromEntries(rows.map((row) => {
        const project = row.key.slice(2);
        const settings = row.value as SeatTickSettings;
        return [project, mapTurboEpisodes(settings.project === project ? settings : { ...settings, project }, decodeTurboAuthority)] as const;
      })),
    }),
    toFile: (file) => ({ ...file, projects: Object.fromEntries(Object.entries(file.projects)
      .map(([project, row]) => [project, withInstructionLines(mapTurboEpisodes(row, encodeTurboAuthority))])) }),
    readLegacy: readLegacySettingsFile,
    error: (message, cause) => new Error(message, { cause }),
  });
}

/** The store's legacy import spec, for the import driver and its tests. */
export function seatTickSettingsLegacyCollection(filePath = seatTickSettingsPath()) {
  return settingsStore().legacyCollection(filePath);
}

/** Import `seat-tick-settings.json` into SQLite now (the Viewer's activation). */
export function importLegacySeatTickSettings(
  filePath = seatTickSettingsPath(),
  options: { reconcile: boolean; hooks?: LegacyImportHooks } = { reconcile: true },
): LegacyImportOutcome {
  return settingsStore().importLegacy(filePath, options);
}

/** Write `seat-tick-settings.json` from SQLite for a rollback release that predates #1870. */
export function checkpointSeatTickSettingsRollbackMirrorForDemotion(filePath = seatTickSettingsPath()): void {
  settingsStore().checkpointRollbackMirror(filePath);
}

/** SQLite rows bypass the legacy parser. Validate a caller's projection without
 * normalizing unrelated rows inside the shared store's read-modify-write. */
function withValidatedMaintenanceWindow(settings: SeatTickSettings): SeatTickSettings {
  const maintenance = settings.maintenance;
  if (maintenance?.window == null) return settings;
  const window = normalizeMaintenanceWindow(maintenance.window);
  return { ...settings, maintenance: window ? { ...maintenance, window } : null };
}

function localTurboHistory(history: TurboSetting[] | undefined, project: string): TurboSetting[] | undefined {
  return history?.filter(episode => turboBelongsToProject(episode, project));
}

function withProjectTurbo(settings: SeatTickSettings, now: number): SeatTickSettings {
  if (!settings.turbo && !settings.turboHistory) return settings;
  const next = { ...settings };
  const turbo = projectTurboAutonomy(settings, now);
  if (turbo) next.turbo = turbo;
  else delete next.turbo;
  if (settings.turboHistory) next.turboHistory = localTurboHistory(settings.turboHistory, settings.project);
  return next;
}

export function readSeatTickSettings(project: string, filePath = seatTickSettingsPath()): SeatTickSettings {
  const row = settingsStore().readRow(filePath, projectKey(project))?.value as SeatTickSettings | undefined;
  const settings = row ? withProjectTurbo(mapTurboEpisodes({ ...row, project }, decodeTurboAuthority), Date.now()) : defaultSeatTickSettings(project);
  return withInstructionLines(withValidatedMaintenanceWindow(settings));
}

export function readSeatTickSettingsFile(filePath = seatTickSettingsPath()): Record<string, SeatTickSettings> {
  const now = Date.now();
  return Object.fromEntries(Object.entries(settingsStore().read(filePath).projects)
    .map(([project, row]) => [project, withInstructionLines(withValidatedMaintenanceWindow(withProjectTurbo(row, now)))]));
}

/** Serialized read-modify-write of one project's row. Only that row is
    written, so two writers of different projects cannot clobber each other. */
export function writeSeatTickSettings(project: string, settings: SeatTickSettings, filePath = seatTickSettingsPath()): void {
  // Project succession copies a row. Episode-linked authorization stays with its original project.
  const next = { ...settings, project };
  if (next.turbo && !turboBelongsToProject(next.turbo, project)) delete next.turbo;
  if (next.turboHistory) next.turboHistory = localTurboHistory(next.turboHistory, project);
  settingsStore().mutate(filePath, (file) => ({
    next: { ...file, projects: { ...file.projects, [project]: withInstructionLines(next) } },
    result: undefined,
  }));
}

/** Board maintenance is on unless someone turned it off; a record that cannot
    be read stays off. */
function maintenanceEnabled(setting: SeatTickSettings["maintenance"]): boolean {
  return setting === null ? false : setting?.enabled ?? true;
}

export function effectiveCurationSetting(settings: Pick<SeatTickSettings, "curation">) {
  const intervalHours = settings.curation?.intervalHours ?? 6;
  return { enabled: settings.curation?.enabled ?? true, intervalHours, intervalMs: intervalHours * 3_600_000 };
}

/**
 * The settings one check decides on: the record with its own expiry applied.
 *
 * The expiry is evaluated at read time rather than by a timer, so a Viewer that
 * was not running when it passed still reads the default afterwards, and a
 * setting with no expiry is simply one this function never rewrites.
 */
export function seatTickDefaultInterval(project: string, ordinaryIntervalMs: number): number {
  return isLegatusProject(project) ? LEGATUS_DEFAULT_WAKE_INTERVAL_MS : ordinaryIntervalMs;
}

export function effectiveSeatTickSettings(
  settings: SeatTickSettings,
  nowMs: number,
  defaultWakeIntervalMs: number,
): EffectiveSeatTickSettings {
  settings = withValidatedMaintenanceWindow(settings);
  const legatus = isLegatusProject(settings.project);
  defaultWakeIntervalMs = seatTickDefaultInterval(settings.project, defaultWakeIntervalMs);
  const intervalHours = settings.maintenance?.intervalHours ?? 3;
  const maintenance = { enabled: maintenanceEnabled(settings.maintenance), intervalHours, intervalMs: intervalHours * 3_600_000, window: settings.maintenance?.window ?? null };
  const expiry = settings.until ? Date.parse(settings.until) : Number.NaN;
  const lapsed = Number.isFinite(expiry) && expiry <= nowMs && !seatTickSettingsAreDefault(settings);
  const configured = settings.updatedAt !== null;
  const turbo = endedTurbo(projectTurboAutonomy(settings, nowMs), nowMs);
  const turboHistory = localTurboHistory(settings.turboHistory, settings.project);
  if (lapsed || seatTickSettingsAreDefault(settings)) {
    return {
      release: settings.release, curation: effectiveCurationSetting(settings), curationSetting: settings.curation, maintenance, maintenanceSetting: settings.maintenance, autoRotate: settings.autoRotate,
      autonomy: endedAutonomy(settings.autonomy, nowMs), autonomyHistory: settings.autonomyHistory,
      turbo, turboHistory,
      enabled: true,
      wakeIntervalMs: defaultWakeIntervalMs,
      reason: settings.reason,
      instructionLines: seatTickInstructionLines(settings),
      instructionsReviewedAt: settings.instructionsReviewedAt,
      /* The prompt survives the branch that discards the schedule setting,
         because it was never part of it. */
      monitorPrompt: settings.monitorPrompt,
      ...storedSeatTickNoteLines(settings),
      until: null,
      updatedAt: settings.updatedAt,
      isDefault: true,
      configured,
      lapsed,
      setBy: lapsed ? settings.setBy : null,
      legatusScheduleHistory: settings.legatusScheduleHistory,
    };
  }
  return {
    release: settings.release, curation: effectiveCurationSetting(settings), curationSetting: settings.curation, maintenance, maintenanceSetting: settings.maintenance, autoRotate: settings.autoRotate,
    autonomy: endedAutonomy(settings.autonomy, nowMs), autonomyHistory: settings.autonomyHistory,
    turbo, turboHistory,
    enabled: settings.enabled,
    wakeIntervalMs: settings.wakeIntervalMinutes === null
      ? defaultWakeIntervalMs
      : Math.round(Math.max(legatus ? LEGATUS_MIN_WAKE_INTERVAL_MINUTES : 0, settings.wakeIntervalMinutes) * 60_000),
    reason: settings.reason,
    instructionLines: seatTickInstructionLines(settings),
    instructionsReviewedAt: settings.instructionsReviewedAt,
    monitorPrompt: settings.monitorPrompt,
    ...storedSeatTickNoteLines(settings),
    until: settings.until,
    updatedAt: settings.updatedAt,
    isDefault: false,
    configured,
    lapsed: false,
    setBy: settings.setBy,
    legatusScheduleHistory: settings.legatusScheduleHistory,
  };
}

/**
 * The row a lapsed setting is written back as (#1275, amended by #1280).
 *
 * An expiry ends the SCHEDULE its caller set, so that is what this restores.
 * The prompt is not part of that setting and stays, together with who wrote the
 * row and when, rather than disappearing at a deadline that was set for
 * something else — a seat that quieted itself until noon and separately left
 * words for its own wakes gets those words back at noon along with its tick.
 *
 * The panel instructions (stored as reason) also survive: expiry ends the
 * cadence setting, while both instruction fields stand until cleared.
 */
export function seatTickSettingsAfterLapse(
  project: string,
  lapsed: Pick<EffectiveSeatTickSettings, "reason" | "monitorPrompt" | "updatedAt" | "setBy"> & Partial<Pick<EffectiveSeatTickSettings, "monitorPromptLines" | "instructionsReviewedAt" | "instructionLines" | "maintenanceSetting" | "curationSetting" | "autoRotate" | "release" | "autonomy" | "autonomyHistory" | "turbo" | "turboHistory" | "legatusScheduleHistory">>,
): SeatTickSettings {
  const restored = { ...defaultSeatTickSettings(project), ...(lapsed.legatusScheduleHistory ? { legatusScheduleHistory: lapsed.legatusScheduleHistory } : {}) };
  if (!lapsed.instructionsReviewedAt && !lapsed.reason && !lapsed.monitorPrompt && lapsed.maintenanceSetting === undefined && !lapsed.curationSetting && !lapsed.autoRotate && !lapsed.release && !lapsed.autonomy && !lapsed.autonomyHistory?.length && !lapsed.turbo && !lapsed.turboHistory?.length) return restored;
  return { ...restored, ...(lapsed.curationSetting ? { curation: lapsed.curationSetting } : {}), ...(lapsed.autonomy ? { autonomy: lapsed.autonomy } : {}), ...(lapsed.autonomyHistory ? { autonomyHistory: lapsed.autonomyHistory } : {}), ...(lapsed.turbo ? { turbo: lapsed.turbo } : {}), ...(lapsed.turboHistory ? { turboHistory: lapsed.turboHistory } : {}), ...(lapsed.release ? { release: lapsed.release } : {}), ...(lapsed.maintenanceSetting !== undefined ? { maintenance: lapsed.maintenanceSetting } : {}), ...(lapsed.autoRotate ? { autoRotate: lapsed.autoRotate } : {}), instructionsReviewedAt: lapsed.instructionsReviewedAt, reason: lapsed.reason, ...(lapsed.instructionLines ? { instructionLines: lapsed.instructionLines } : {}), monitorPrompt: lapsed.monitorPrompt, ...storedSeatTickNoteLines(lapsed), updatedAt: lapsed.updatedAt, setBy: lapsed.setBy };
}

export type SeatTickSettingsChangeResult =
  | { ok: true; settings: SeatTickSettings; notes?: string[]; replacedInherited?: SeatTickInstructionLine[] }
  | { ok: false; error: string; code?: "workspace_forbidden" };

/**
 * Apply one change to a project's settings. Pure, so every refusal is testable
 * without a file.
 *
 * The one thing a change must carry is a REASON whenever it departs from the
 * default. That is not a limit on what may be decided — anything may be
 * decided, including off for ever — it is what keeps a deliberately quiet tick
 * distinguishable from a broken one. Restoring the default needs no reason:
 * the record it clears already said why the tick was quiet.
 */
type SeatTickChangeContext = {
  at: string; actor: SeatTickSettingsActor; instructionActor?: SeatTickSettingsActor;
  activeSeat?: { conversationId: string | null; seatEpoch: number } | null; turbo?: TurboChangeContext;
  authorize?: () => boolean;
};

export function applySeatTickSettingsChange(
  current: SeatTickSettings,
  change: SeatTickSettingsChange,
  context: SeatTickChangeContext,
): SeatTickSettingsChangeResult {
  if (context.authorize && !context.authorize()) return { ok: false, code: "workspace_forbidden", error: "Legatus seat or project access changed before the settings write" };
  if (change.enabled !== undefined || change.wakeIntervalMinutes !== undefined || change.autonomy !== undefined || change.autonomyDecision !== undefined || change.turbo !== undefined) {
    const effective = effectiveSeatTickSettings(current, Date.parse(context.at), 60 * 60_000);
    if (effective.lapsed) current = seatTickSettingsAfterLapse(current.project, effective);
  }
  const touched = ["enabled", "wakeIntervalMinutes", "reason", "clearUnknownInstructions", "replaceOtherInstructions", "removeSeatNotes", "removeNoteLines", "monitorPrompt", "noteOrigin", "noteSource", "until", "maintenance", "curation", "autoRotate", "release", "autonomy", "autonomyDecision", "turbo"].filter((key) => Object.hasOwn(change, key));
  const foreignLegatus = context.actor.kind === "legatus" && context.actor.project !== current.project;
  if (foreignLegatus && (touched.some(key => !["enabled", "wakeIntervalMinutes", "reason"].includes(key))
    || !touched.some(key => key === "enabled" || key === "wakeIntervalMinutes"))) {
    return { ok: false, error: "Legatus can change another seat’s wake interval and on/off setting" };
  }
  if (touched.length === 0) return { ok: false, error: "a tick settings change needs at least one field" };

  if (Object.hasOwn(change, "clearUnknownInstructions")) {
    if (change.clearUnknownInstructions !== true) return { ok: false, error: "clearUnknownInstructions must be true" };
    const author = context.instructionActor ?? context.actor;
    if (author.kind !== "gateway") return { ok: false, error: "only an operator can remove instructions with unknown authors" };
    if (!Object.hasOwn(change, "reason")) {
      const kept = seatTickInstructionLines(current).filter(line => !hasUnknownAuthor(line));
      current = { ...current, reason: kept.map(line => line.text).join("\n") || null, instructionLines: kept };
    }
  }
  if (Object.hasOwn(change, "replaceOtherInstructions")) {
    if (change.replaceOtherInstructions !== true) return { ok: false, error: "replaceOtherInstructions must be true" };
    const author = context.instructionActor ?? context.actor;
    if (author.kind !== "gateway") return { ok: false, error: "only an operator can replace other authors’ instructions" };
    if (typeof change.reason !== "string" || !change.reason.trim()) {
      return { ok: false, error: "an operator replacement is required when replacing other authors’ instructions" };
    }
    const kept = seatTickInstructionLines(current).filter(line => line.author?.kind === "gateway");
    current = { ...current, reason: kept.map(line => line.text).join("\n") || null, instructionLines: kept };
  }
  const removing = Object.hasOwn(change, "removeSeatNotes");
  if (removing) {
    const author = context.instructionActor ?? context.actor;
    if (author.kind !== "gateway") return { ok: false, error: "only an operator can remove seat notes" };
    /* Both rewrite the stored lines before the removal could name them. */
    if (Object.hasOwn(change, "replaceOtherInstructions") || (Object.hasOwn(change, "clearUnknownInstructions") && !Object.hasOwn(change, "reason"))) {
      return { ok: false, error: "removeSeatNotes goes with the operator's own reason only, not with replaceOtherInstructions or a clearUnknownInstructions without reason" };
    }
  }

  const enabled = Object.hasOwn(change, "enabled") ? change.enabled : current.enabled;
  if (typeof enabled !== "boolean") return { ok: false, error: "enabled must be a boolean" };

  let wakeIntervalMinutes = current.wakeIntervalMinutes;
  if (Object.hasOwn(change, "wakeIntervalMinutes")) {
    const raw = change.wakeIntervalMinutes;
    if (raw === null) wakeIntervalMinutes = null;
    else if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
      return { ok: false, error: "wakeIntervalMinutes must be a positive number of minutes, or null for the default" };
    } else if (isLegatusProject(current.project) && raw < LEGATUS_MIN_WAKE_INTERVAL_MINUTES) {
      return { ok: false, error: `Legatus wakes require at least ${LEGATUS_MIN_WAKE_INTERVAL_MINUTES} minutes` };
    } else if (raw > SEAT_TICK_MAX_WAKE_INTERVAL_MINUTES) {
      return { ok: false, error: `wakeIntervalMinutes must be at most ${SEAT_TICK_MAX_WAKE_INTERVAL_MINUTES}; disable the tick instead of setting a longer interval` };
    } else {
      wakeIntervalMinutes = raw;
    }
  }

  let legatusScheduleHistory = current.legatusScheduleHistory;
  if (context.actor.kind === "legatus") {
    if (change.reason != null && (typeof change.reason !== "string" || change.reason.length > REASON_LIMIT)) {
      return { ok: false, error: `reason must be at most ${REASON_LIMIT} characters` };
    }
    const why = typeof change.reason === "string" ? redactMonitorText(change.reason).trim().slice(0, REASON_LIMIT) || null : null;
    legatusScheduleHistory = [...(legatusScheduleHistory ?? []), {
      at: context.at, by: context.actor, enabled, wakeIntervalMinutes, why,
    }].slice(-LEGATUS_SCHEDULE_HISTORY_LIMIT);
    // A foreign schedule edit keeps the destination's instructions and other controls.
    if (foreignLegatus) return { ok: true, settings: {
      ...current, enabled, wakeIntervalMinutes, setBy: context.actor, updatedAt: context.at, legatusScheduleHistory,
    } };
  }

  let until = current.until;
  if (Object.hasOwn(change, "until")) {
    const raw = change.until;
    if (raw === null) until = null;
    else if (typeof raw !== "string" || !Number.isFinite(Date.parse(raw))) {
      return { ok: false, error: "until must be an ISO instant, or null for a setting that stands until it is changed" };
    } else {
      until = new Date(Date.parse(raw)).toISOString();
    }
  }

  let reason = current.reason;
  const instructionAuthor = context.instructionActor ?? context.actor;
  const designated = instructionAuthor.kind === "manager" && !!instructionAuthor.project
    && canonicalOrchestratorProject(instructionAuthor.project) === canonicalOrchestratorProject(current.project)
    && !!instructionAuthor.conversationId && !!context.activeSeat?.conversationId && instructionAuthor.conversationId === context.activeSeat.conversationId
    && instructionAuthor.seatEpoch === context.activeSeat.seatEpoch;
  const inherited = designated && Object.hasOwn(change, "reason")
    ? seatTickInstructionLines(current).filter(line => seatMayInheritInstruction(line, current.project, canonicalOrchestratorProject, instructionAuthor)
      && !(line.author?.kind === "manager" && line.author.conversationId === instructionAuthor.conversationId && line.author.seatEpoch === instructionAuthor.seatEpoch)) : [];
  let instructionLines = seatTickInstructionLines(current);
  if (Object.hasOwn(change, "reason") || removing) {
    const author = context.instructionActor ?? context.actor;
    const overLimit = (count: number) => ({ ok: false as const, error: textLengthError("instructions (reason)", count, REASON_LIMIT, "UTF-16 code units") });
    /* The panel's counter runs this same preview over its draft. */
    const previewOf = (text: string | null | undefined) => previewSeatTickInstructions(current, {
      ...(text !== undefined ? { text } : {}),
      ...(designated ? { claimInherited: (line: SeatTickInstructionLine) => seatMayInheritInstruction(line, current.project, canonicalOrchestratorProject, instructionAuthor) } : {}),
      claimUnknown: text !== undefined && Object.hasOwn(change, "clearUnknownInstructions"),
      ...(removing ? { removeSeatNotes: change.removeSeatNotes } : {}),
    }, author, context.at);
    const joinedLength = (lines: SeatTickInstructionLine[]) => lines.map(line => line.text).join("\n").length;
    let text: string | null | undefined;
    if (Object.hasOwn(change, "reason")) {
      if (author.kind === "unidentified") return { ok: false, error: "instruction writes need an identified author" };
      const raw = change.reason;
      if (raw === null) text = null;
      else if (typeof raw !== "string") return { ok: false, error: "reason must be a string" };
      else {
        const redacted = redactMonitorText(raw).trim();
        if (raw.length > REASON_LIMIT || redacted.length > REASON_LIMIT) {
          /* The refusal names the total the panel previews for the text as
             sent, seat notes included, and never less than what was sent. */
          const sent = previewOf(raw.trim() || null);
          return overLimit(sent.ok ? Math.max(raw.length, joinedLength(sent.lines)) : raw.length);
        }
        text = redacted || null;
      }
    }
    const preview = previewOf(text);
    if (!preview.ok) return preview;
    instructionLines = preview.lines;
    reason = instructionLines.map(line => line.text).join("\n") || null;
    if ((reason?.length ?? 0) > REASON_LIMIT) return overLimit(reason!.length);
  }

  /* Set, replaced and cleared through this one surface. Like the panel
     instructions it is refused, not clamped, when it runs long
     (#1450): a state note whose tail is dropped silently is a note the seat
     believes it still has. The error names the limit and the given length so
     the writer can shorten it; nothing is stored on a refusal. */
  let monitorPrompt = current.monitorPrompt ?? null;
  if (Object.hasOwn(change, "monitorPrompt")) {
    const raw = change.monitorPrompt;
    if (raw === null) monitorPrompt = null;
    else if (typeof raw !== "string") return { ok: false, error: "monitorPrompt must be a string, or null to clear it" };
    else {
      const redacted = redactMonitorText(raw).trim();
      if (raw.length > SEAT_TICK_PROMPT_LIMIT || redacted.length > SEAT_TICK_PROMPT_LIMIT) {
        return { ok: false, error: textLengthError("monitorPrompt", Math.max(raw.length, redacted.length), SEAT_TICK_PROMPT_LIMIT, "UTF-16 code units") };
      }
      monitorPrompt = redacted || null;
    }
  }
  const noteAuthor = context.instructionActor ?? context.actor;
  let monitorPromptLines = seatTickNoteLines(current);
  if ((Object.hasOwn(change, "noteOrigin") || Object.hasOwn(change, "noteSource")) && typeof change.monitorPrompt !== "string") {
    return { ok: false, error: "noteOrigin and noteSource describe the note lines the same call writes" };
  }
  if (Object.hasOwn(change, "monitorPrompt")) {
    const declared = change.noteOrigin;
    if (declared !== undefined && !SEAT_TICK_NOTE_ORIGINS.includes(declared)) {
      return { ok: false, error: `noteOrigin must be ${SEAT_TICK_NOTE_ORIGINS.join(", ")}` };
    }
    if (change.noteSource !== undefined && typeof change.noteSource !== "string") return { ok: false, error: "noteSource must be a string" };
    const source = redactMonitorText(change.noteSource ?? "").replace(/\s+/g, " ").trim();
    if (source.length > SEAT_TICK_NOTE_SOURCE_LIMIT) return { ok: false, error: textLengthError("noteSource", source.length, SEAT_TICK_NOTE_SOURCE_LIMIT, "UTF-16 code units") };
    const operator = noteWrittenByOperator(noteAuthor);
    if (declared && declared !== "conclusion" && !source && !operator) {
      return { ok: false, error: `a note line recorded as ${declared === "operator" ? "an order of the operator" : "a decision"} needs noteSource: the message, form or link it comes from. Without one, record it as your own conclusion` };
    }
    monitorPromptLines = replaceSeatTickNote(current, monitorPrompt, { author: noteAuthor, at: context.at,
      origin: declared ?? (operator ? "operator" : noteAuthor.kind === "unidentified" ? null : "conclusion"), ...(source ? { source } : {}) });
    monitorPrompt = monitorPromptLines.map(line => line.text).join("\n") || null;
  }
  if (Object.hasOwn(change, "removeNoteLines")) {
    if (noteAuthor.kind !== "gateway") return { ok: false, error: "only an operator can remove lines of the standing note" };
    if (Object.hasOwn(change, "monitorPrompt")) return { ok: false, error: "send either monitorPrompt or removeNoteLines, not both" };
    const removed = removeSeatTickNoteLines(current, change.removeNoteLines);
    if (!removed.ok) return removed;
    const left = removed.lines.map(line => line.text).join("\n");
    monitorPromptLines = left.trim() ? removed.lines : [];
    monitorPrompt = left.trim() ? left : null;
  }

  let maintenance = current.maintenance;
  const notes: string[] = [];
  if (Object.hasOwn(change, "maintenance")) {
    const raw = change.maintenance;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "maintenance must be an object" };
    const on = Object.hasOwn(raw, "enabled") ? raw.enabled : maintenanceEnabled(maintenance);
    if (typeof on !== "boolean") return { ok: false, error: "maintenance.enabled must be a boolean" };
    let hours = maintenance?.intervalHours ?? 3;
    if (Object.hasOwn(raw, "intervalHours")) {
      const given = raw.intervalHours;
      const number = typeof given === "number" ? given : typeof given === "string" && given.trim() ? Number(given) : NaN;
      if (given === null) hours = 3;
      else if (!Number.isFinite(number)) notes.push("maintenance.intervalHours was not a number; kept the stored interval");
      else {
        hours = Math.max(1, Math.min(168, Math.round(number)));
        if (hours !== given) notes.push(`maintenance.intervalHours normalized to ${hours}`);
      }
    }
    let window = maintenance?.window ?? null;
    if (Object.hasOwn(raw, "window")) {
      window = raw.window === null ? null : normalizeMaintenanceWindow(raw.window);
      if (raw.window !== null && !window) return { ok: false, error: "maintenance.window requires an IANA time zone, weekdays 1–7, and integer hours 0 <= startHour < endHour <= 24" };
    }
    maintenance = { enabled: on, intervalHours: hours, window, updatedAt: context.at, setBy: context.actor };
  }
  let curation = current.curation;
  if (Object.hasOwn(change, "curation")) {
    const raw = change.curation;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "curation must be an object" };
    const on = Object.hasOwn(raw, "enabled") ? raw.enabled : curation?.enabled ?? true;
    if (typeof on !== "boolean") return { ok: false, error: "curation.enabled must be a boolean" };
    let hours = curation?.intervalHours ?? 6;
    if (Object.hasOwn(raw, "intervalHours")) {
      const given = raw.intervalHours;
      const number = typeof given === "number" ? given : typeof given === "string" && given.trim() ? Number(given) : NaN;
      if (given === null) hours = 6;
      else if (!Number.isFinite(number)) notes.push("curation.intervalHours was not a number; kept the stored interval");
      else {
        hours = Math.max(1, Math.min(168, Math.round(number)));
        if (hours !== given) notes.push(`curation.intervalHours normalized to ${hours}`);
      }
    }
    curation = { enabled: on, intervalHours: hours, updatedAt: context.at, setBy: context.actor };
  }
  let autoRotate = current.autoRotate;
  if (Object.hasOwn(change, "autoRotate")) {
    const raw = change.autoRotate;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "autoRotate must be an object" };
    const on = Object.hasOwn(raw, "enabled") ? raw.enabled : autoRotate?.enabled ?? false;
    if (typeof on !== "boolean") return { ok: false, error: "autoRotate.enabled must be a boolean" };
    const why = typeof raw.why === "string" ? redactMonitorText(raw.why).trim().slice(0, 200) || null : null;
    if (context.actor.kind !== "gateway" && !why) return { ok: false, error: "autoRotate.why is required: say why automatic rotation is being changed and on whose request" };
    let percent = autoRotate?.thresholdPercent ?? AUTO_ROTATE_DEFAULT_PERCENT;
    if (Object.hasOwn(raw, "thresholdPercent")) {
      const given = raw.thresholdPercent;
      const number = typeof given === "number" ? given : typeof given === "string" && given.trim() ? Number(given) : NaN;
      if (given === null) percent = AUTO_ROTATE_DEFAULT_PERCENT;
      else if (!Number.isFinite(number)) notes.push("autoRotate.thresholdPercent was not a number; kept the stored threshold");
      else {
        percent = Math.max(50, Math.min(90, Math.round(number)));
        if (percent !== given) notes.push(`autoRotate.thresholdPercent normalized to ${percent}`);
      }
    }
    let maxAgeHours = autoRotate?.maxAgeHours;
    if (Object.hasOwn(raw, "maxAgeHours")) {
      const given = raw.maxAgeHours;
      const number = typeof given === "number" ? given : typeof given === "string" && given.trim() ? Number(given) : NaN;
      if (given === null) maxAgeHours = undefined;
      else if (!Number.isFinite(number)) notes.push("autoRotate.maxAgeHours was not a number; kept the stored age limit");
      else {
        maxAgeHours = Math.max(0, Math.min(AUTO_ROTATE_MAX_AGE_HOURS, Math.round(number)));
        if (maxAgeHours !== given) notes.push(`autoRotate.maxAgeHours normalized to ${maxAgeHours}`);
      }
    }
    autoRotate = { enabled: on, thresholdPercent: percent, ...(maxAgeHours !== undefined ? { maxAgeHours } : {}), updatedAt: context.at, setBy: context.actor, why };
  }
  let release = current.release;
  if (Object.hasOwn(change, "release")) {
    try { release = changeRelease(release, change.release!, context, current.project); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : "invalid release change" }; }
  }
  const now = Date.parse(context.at);
  const previousAutonomy = endedAutonomy(current.autonomy, now);
  let autonomy = previousAutonomy;
  const autonomyContext = autonomy?.proactive?.enabled || change.autonomy?.proactive !== undefined
    ? { ...context, actor: context.instructionActor ?? context.actor } : context;
  const autonomyHistory = [...(current.autonomyHistory ?? [])];
  if (Object.hasOwn(change, "autonomy")) {
    try {
      const next = changeAutonomy(autonomy, change.autonomy!, autonomyContext, current.project, enabled);
      if (autonomy && next?.startedAt !== autonomy.startedAt) autonomyHistory.push(autonomy);
      autonomy = next;
    } catch (error) { return { ok: false, error: (error as Error).message }; }
  }
  if (autonomy?.enabled && !enabled) {
    try { autonomy = changeAutonomy(autonomy, { enabled: false, why: change.reason ?? current.reason ?? "Wakes turned off" }, autonomyContext, current.project, false); }
    catch (error) { return { ok: false, error: (error as Error).message }; }
  }
  const turboChange = change.turbo;
  const fixedDuration = turboChange && Object.hasOwn(turboChange, "hours") && turboChange.hours !== "episode";
  let turbo: TurboSetting | null;
  const turboHistory = localTurboHistory(current.turboHistory, current.project) ?? [];
  try {
    // An explicit duration detaches the running Turbo before a simultaneous autonomy edit takes effect.
    turbo = endedTurbo(projectTurboAutonomy(current, now), now);
    if (!fixedDuration) turbo = syncTurboAutonomy(turbo, previousAutonomy, autonomy, context.at, context.instructionActor ?? context.actor);
    if (Object.hasOwn(change, "turbo")) {
      let next = changeTurbo(turbo, turboChange!, context, current.project, autonomy);
      if (fixedDuration && next?.autonomyEpisode) {
        next = projectTurboAutonomy({ project: current.project, turbo: next, autonomy, autonomyHistory }, now);
      }
      if (turbo && next?.startedAt !== turbo.startedAt) turboHistory.push(turbo);
      if (turboHistory.slice(0, -TURBO_HISTORY_LIMIT).some(episode => episode.switches.some(row => ["applying", "switched", "armed", "reverting"].includes(row.state) || row.state === "failed" && row.startedAt))) {
        return { ok: false, error: "a previous Turbo run is still returning conversations; wait for it before starting another run" };
      }
      turbo = next;
    }
  } catch (error) { return { ok: false, error: (error as Error).message }; }
  if (change.autonomyDecision !== undefined) {
    const d = change.autonomyDecision;
    if (context.actor.kind !== "manager" || context.actor.project !== current.project) return { ok: false, error: "only this project's seat records autonomous decisions" };
    if (!autonomy || !autonomyActive(autonomy, Date.parse(context.at)) || d?.startedAt !== autonomy.startedAt) return { ok: false, error: "this autonomy episode is no longer active" };
    if (!d || ["id", "decision", "why", "undo"].some(key => typeof d[key as keyof typeof d] !== "string" || !String(d[key as keyof typeof d]).trim() || String(d[key as keyof typeof d]).length > 2000)) return { ok: false, error: "autonomyDecision needs id, decision, why and undo (1–2000 characters each)" };
    if (d.taskId !== undefined && (typeof d.taskId !== "string" || !d.taskId || d.taskId.length > 200)) return { ok: false, error: "invalid autonomyDecision.taskId" };
    const decision = { id: d.id, decision: redactMonitorText(d.decision), why: redactMonitorText(d.why), undo: redactMonitorText(d.undo), ...(d.taskId ? { taskId: d.taskId } : {}), ...(d.review ? { review: d.review, reviewState: "pending" as const } : {}) };
    const prior = autonomy.decisions.find(entry => entry.id === d.id);
    if (prior && (["decision", "why", "undo", "taskId"].some(key => prior[key as keyof typeof prior] !== decision[key as keyof typeof decision]) || JSON.stringify(prior.review) !== JSON.stringify(d.review))) return { ok: false, error: "autonomous decision id already records different content" };
    if (!prior) autonomy = { ...autonomy, decisions: [...autonomy.decisions, { ...decision, at: context.at, by: context.actor }] };
  }
  /* Logging a decision is not an edit of the settings: the row keeps the
     operator's last real change as its editor, and the decision keeps its own author. */
  const decisionOnly = Object.keys(change).every(key => key === "autonomyDecision" || change[key as keyof SeatTickSettingsChange] === undefined);
  const next: SeatTickSettings = {
    ...(autonomy ? { autonomy } : {}),
    ...(autonomyHistory.length ? { autonomyHistory } : {}),
    ...(turbo ? { turbo } : {}),
    ...(turboHistory.length ? { turboHistory: turboHistory.slice(-TURBO_HISTORY_LIMIT) } : {}),
    ...(release ? { release } : {}),
    project: current.project,
    ...(legatusScheduleHistory ? { legatusScheduleHistory } : {}),
    ...(maintenance !== undefined ? { maintenance } : {}),
    ...(curation ? { curation } : {}),
    ...(autoRotate ? { autoRotate } : {}),
    enabled,
    wakeIntervalMinutes,
    reason,
    instructionsReviewedAt: designated && Object.hasOwn(change, "reason") ? context.at : current.instructionsReviewedAt,
    monitorPrompt,
    ...storedSeatTickNoteLines({ monitorPrompt, monitorPromptLines }),
    until,
    updatedAt: decisionOnly ? current.updatedAt : context.at,
    setBy: decisionOnly ? current.setBy : context.actor,
    ...(instructionLines.length || current.instructionLines ? { instructionLines } : {}),
  };
  const replacedInherited = inherited.filter(line => !instructionLines.includes(line));
  const inheritance = replacedInherited.length ? { replacedInherited } : {};
  if (!seatTickSettingsAreDefault(next) && !next.reason) {
    return { ok: false, error: "instructions (reason) are required when the tick is disabled or its wake interval changes. Write what the seat should do and when it should stop; a quiet tick without instructions is indistinguishable from a broken one" };
  }
  /* Restoring a schedule clears its interval and expiry. The panel's
     instructions and the seat's own note stand until explicitly cleared;
     both are delivered independently of the cadence. */
  if (seatTickSettingsAreDefault(next)) {
    return { ok: true, ...inheritance, settings: { ...next, wakeIntervalMinutes: null, until: null }, ...(notes.length ? { notes } : {}) };
  }
  return { ok: true, ...inheritance, settings: next, ...(notes.length ? { notes } : {}) };
}

/** Where a line edit lands in the note; see {@link LineTarget}. */
export type SeatTickNoteLineTarget = LineTarget;

/**
 * Edits to one line of the monitor note (#2030), so a seat keeping its lane
 * ledger there changes a lane line by sending that line, never the whole note:
 * rewriting a 2.3 KB note to change one line cost one seat 337 KB of input.
 * Applied in this order, each against the note as the previous one left it.
 */
export type SeatTickNoteLineEdits = LineEdits;

/** The note after its line edits, or why they were refused. Pure: the stored
    note is handed in, and the result is written through
    {@link applySeatTickSettingsChange} like a whole new note, under the same
    limit and redaction. An edit that leaves nothing clears the note. */
export function applySeatTickNoteLineEdits(
  note: string | null,
  edits: SeatTickNoteLineEdits,
): { ok: true; monitorPrompt: string | null } | { ok: false; error: string } {
  const edited = applyLineEdits(note, edits, "the note");
  return edited.ok ? { ok: true, monitorPrompt: edited.value } : { ok: false, error: edited.error };
}

/** A report acknowledgement merges into the latest row, preserving concurrent edits. */
export function markAutonomyReported(project: string, startedAt: string, at: string, filePath = seatTickSettingsPath()): void {
  settingsStore().mutate(filePath, file => {
    const current = file.projects[project];
    if (!current) throw new Error("autonomy episode not found");
    const mark = (episode: AutonomySetting) => episode.startedAt === startedAt ? { ...endedAutonomy(episode, Date.parse(at))!, reportAt: at } : episode;
    const next = { ...current, ...(current.autonomy ? { autonomy: mark(current.autonomy) } : {}),
      ...(current.autonomyHistory ? { autonomyHistory: current.autonomyHistory.map(mark) } : {}) };
    return { next: { ...file, projects: { ...file.projects, [project]: next } }, result: undefined };
  });
}

/** Apply against the locked row so an extension cannot overwrite a decision or an end report. */
export function changeSeatTickSettings(project: string, change: SeatTickSettingsChange, context: SeatTickChangeContext, filePath = seatTickSettingsPath(),
  /** Written in the same transaction, and only when the change is accepted. */
  alongside?: (db: Database) => void): SeatTickSettingsChangeResult {
  if (context.actor.kind === "legatus") {
    const actor = context.actor;
    const authorize = context.authorize;
    context = { ...context, authorize: () => seatTickSettingsActorCanReach(actor, project) && (authorize?.() ?? true) };
  }
  return settingsStore().mutate(filePath, file => {
    const result = applySeatTickSettingsChange(file.projects[project] ?? defaultSeatTickSettings(project), change, { ...context, activeSeat: orchestratorSeatFor(project).active });
    return { next: result.ok ? { ...file, projects: { ...file.projects, [project]: result.settings } } : file, result };
  }, alongside && ((db, result) => { if (result.ok) alongside(db); }));
}

/** Whether the standing notes live in this state database, so that a write
    beside them can share their transaction. */
export const seatNotesIn = (database: string, filePath = seatTickSettingsPath()): boolean => legacyDatabasePath(filePath) === database;

/** Takes lines out of standing notes and runs `alongside` in the same
    transaction (docs/design/operator-decisions-table.md §3.9). `lines` answers
    the lines to remove from one project's committed note; what it throws, or
    `alongside` throws, leaves every note as it was. */
export function removeSeatNoteLines<R>(projects: readonly string[], lines: (project: string, note: readonly string[]) => ReadonlySet<string>,
  context: { at: string; actor: SeatTickSettingsActor }, alongside: (db: Database) => R, filePath = seatTickSettingsPath()): R {
  let written: R;
  settingsStore().mutate(filePath, file => {
    const next = { ...file.projects };
    for (const project of projects) {
      const current = file.projects[project];
      const note = current?.monitorPrompt?.split("\n") ?? [];
      const ended = lines(project, note);
      if (!current || !ended.size) continue;
      const kept = note.filter(line => !ended.has(line)).join("\n");
      next[project] = { ...current, monitorPrompt: kept.trim() ? kept : null, updatedAt: context.at, setBy: context.actor };
    }
    return { next: { ...file, projects: next }, result: undefined };
  }, db => { written = alongside(db); });
  return written!;
}

export function expireSeatAutonomy(project: string, now: number, filePath = seatTickSettingsPath()): void {
  settingsStore().mutate(filePath, file => {
    const current = file.projects[project];
    if (!current?.autonomy?.enabled || autonomyActive(current.autonomy, now)) return { next: file, result: undefined };
    const next = withProjectTurbo(current, now);
    return { next: { ...file, projects: { ...file.projects, [project]: { ...next, autonomy: endedAutonomy(current.autonomy, now) } } }, result: undefined };
  });
}

/** Re-read under the store lock: schedule expiry must preserve intervening autonomy edits. */
export function expireSeatSchedule(project: string, now: number, interval: number, filePath = seatTickSettingsPath()): void {
  settingsStore().mutate(filePath, file => {
    const current = file.projects[project];
    if (!current) return { next: file, result: undefined };
    const effective = effectiveSeatTickSettings(current, now, interval);
    if (!effective.lapsed) return { next: file, result: undefined };
    return { next: { ...file, projects: { ...file.projects, [project]: seatTickSettingsAfterLapse(project, effective) } }, result: undefined };
  });
}

/** Form settlement is independently durable; retain failed attempts and allow the same id to retry. */
export function markAutonomyDecisionReview(project: string, startedAt: string, id: string, reviewState: "decided" | "refused", filePath = seatTickSettingsPath()): void {
  settingsStore().mutate(filePath, file => {
    const current = file.projects[project];
    if (!current) throw new Error("autonomy episode not found");
    const mark = (episode: AutonomySetting) => episode.startedAt === startedAt ? { ...episode, decisions: episode.decisions.map(d => d.id === id ? { ...d, reviewState } : d) } : episode;
    const next = { ...current, ...(current.autonomy ? { autonomy: mark(current.autonomy) } : {}), ...(current.autonomyHistory ? { autonomyHistory: current.autonomyHistory.map(mark) } : {}) };
    return { next: { ...file, projects: { ...file.projects, [project]: next } }, result: undefined };
  });
}

/**
 * Merge a sweep step into the episode it belongs to, under the store lock, so
 * a concurrent settings edit is never overwritten. A step for an episode that
 * is no longer current changes nothing and answers null.
 */
export function updateTurboEpisode(project: string, startedAt: string, update: (episode: TurboSetting) => TurboSetting, filePath = seatTickSettingsPath()): TurboSetting | null {
  return settingsStore().patchRows(filePath, 2, tx => {
    const key = projectKey(project);
    const held = tx.get(key);
    if (!held) return null;
    const current = held.value as SeatTickSettings;
    if (current.turbo?.startedAt === startedAt) {
      const episode = projectTurboAutonomy({ ...current, project, turbo: decodeTurboAuthority(current.turbo) }, Date.now());
      if (!episode) return null;
      const turbo = update(episode);
      tx.put({ key, value: { ...current, turbo: encodeTurboAuthority(turbo) } });
      return turbo;
    }
    const index = current.turboHistory?.findIndex(episode => episode.startedAt === startedAt && turboBelongsToProject(episode, project)) ?? -1;
    if (index < 0) return null;
    const turboHistory = [...current.turboHistory!];
    const turbo = update(decodeTurboAuthority(turboHistory[index]!));
    turboHistory[index] = encodeTurboAuthority(turbo);
    tx.put({ key, value: { ...current, turboHistory } });
    return turbo;
  });
}

/** The sweep and credit guard read just their project's row on recurring passes. */
export function readTurboSettings(project: string, filePath = seatTickSettingsPath(), now = Date.now()): Pick<SeatTickSettings, "turbo" | "turboHistory"> {
  const row = settingsStore().readRow(filePath, projectKey(project))?.value as SeatTickSettings | undefined;
  if (!row) return {};
  const { turbo, turboHistory } = withProjectTurbo(mapTurboEpisodes({ ...row, project }, decodeTurboAuthority), now);
  return { turbo, turboHistory };
}
