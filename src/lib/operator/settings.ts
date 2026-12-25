import fs from "node:fs";
import path from "node:path";

import { cachedJsonFile } from "@/lib/state/cachedJsonFile";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { statePath } from "@/lib/configDir";
import { FileTransactionBusyError, withFileTransaction, withFileTransactionAsync, withFileTransactionAttempt, withFileTransactionSync } from "@/lib/state/fileTransaction";

/*
 * The operator's own settings, installation-wide (docs/design/orchestrator-reports.md §4.2).
 *
 * The interface language used to live only in the browser's storage, so no
 * agent and no server surface could know which language the operator chose.
 * The client now writes it here, and `get_orchestrator`, the seat tick's wake,
 * the MCP session instructions and the report renderer read it. There is one
 * interface language per operator: the last choice wins on every device.
 *
 * The time zone rides along because report headers print the operator's local
 * time, and the host's zone is not necessarily theirs.
 *
 * Same shape as `src/lib/projects/settings.ts`: a file snapshot read and an
 * atomic write. An absent or malformed file reads as nothing set.
 */

export type OperatorLocale = "en" | "uk";
export type OperatorLocaleSource = "chosen" | "detected";

export interface OperatorLocaleSetting {
  value: OperatorLocale;
  /** `chosen` came from the language toggle; `detected` is what a client
      showed before anyone chose. A detected value never replaces a chosen one. */
  source: OperatorLocaleSource;
  changedAt: string;
}

export interface OperatorTimeZoneSetting {
  /** IANA zone name the client reported. */
  value: string;
  changedAt: string;
}

export interface CommitAttributionSetting {
  value: boolean;
  changedAt: string;
}

export interface LegatusSetting {
  enabled: boolean;
  changedAt: string;
  changedBy: { kind: "operator" } | { kind: "member"; memberId: string };
}

/** The automatic disk cleaner's switch. Machine-local: a transfer leaves it. */
export interface DiskCleanerSetting {
  value: boolean;
  changedAt: string;
}

export interface OperatorSettings {
  locale: OperatorLocaleSetting | null;
  timeZone: OperatorTimeZoneSetting | null;
  commitAttribution: CommitAttributionSetting | null;
  /** Withhold the operator's own email from commits. Absent means off. */
  protectCommitEmail: CommitAttributionSetting | null;
  legatus: LegatusSetting | null;
  diskCleaner: DiskCleanerSetting | null;
}

interface OperatorSettingsFile {
  schemaVersion: 1;
  locale?: OperatorLocaleSetting;
  timeZone?: OperatorTimeZoneSetting;
  commitAttribution?: CommitAttributionSetting;
  protectCommitEmail?: CommitAttributionSetting;
  legatus?: LegatusSetting;
  diskCleaner?: DiskCleanerSetting;
}

const cache = cachedJsonFile(decodeSettings, "operator/settings");

function settingsFile(): string {
  return statePath("operator-settings.json");
}

export function isOperatorLocale(value: unknown): value is OperatorLocale {
  return value === "en" || value === "uk";
}

/** A zone `Intl` accepts, bounded. Anything else is refused rather than stored. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function localeOf(value: unknown): OperatorLocaleSetting | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isOperatorLocale(record.value) || (record.source !== "chosen" && record.source !== "detected")) return null;
  if (typeof record.changedAt !== "string") return null;
  return { value: record.value, source: record.source, changedAt: record.changedAt };
}

function timeZoneOf(value: unknown): OperatorTimeZoneSetting | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!isTimeZone(record.value) || typeof record.changedAt !== "string") return null;
  return { value: record.value, changedAt: record.changedAt };
}

/** The shape of every on/off setting. */
function switchOf(value: unknown): CommitAttributionSetting | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.value !== "boolean" || typeof record.changedAt !== "string") return null;
  return { value: record.value, changedAt: record.changedAt };
}

function legatusOf(value: unknown): LegatusSetting | null {
  const record = value as Partial<LegatusSetting> | null;
  if (typeof record?.enabled !== "boolean" || typeof record.changedAt !== "string"
    || !Number.isFinite(Date.parse(record.changedAt))) return null;
  const actor = record.changedBy;
  if (actor?.kind === "operator") return { enabled: record.enabled, changedAt: record.changedAt, changedBy: { kind: "operator" } };
  if (actor?.kind === "member" && typeof actor.memberId === "string" && actor.memberId) {
    return { enabled: record.enabled, changedAt: record.changedAt, changedBy: { kind: "member", memberId: actor.memberId } };
  }
  return null;
}

function parseSettings(raw: string | null): Partial<OperatorSettingsFile> {
  if (raw === null) return {};
  const parsed = JSON.parse(raw) as Partial<OperatorSettingsFile> | null;
  if (parsed?.schemaVersion !== 1) throw new Error("invalid operator settings");
  return parsed;
}

function settingsOf(parsed: Partial<OperatorSettingsFile>): OperatorSettings {
  return { locale: localeOf(parsed.locale), timeZone: timeZoneOf(parsed.timeZone),
    commitAttribution: switchOf(parsed.commitAttribution), legatus: legatusOf(parsed.legatus),
    diskCleaner: switchOf(parsed.diskCleaner), protectCommitEmail: switchOf(parsed.protectCommitEmail) };
}

function decodeSettings(raw: string | null): OperatorSettings {
  try { return settingsOf(parseSettings(raw)); }
  catch { return settingsOf({}); }
}

/** Removal and writes need a readable current file. The display cache treats
 * an unavailable snapshot the same as a missing one. */
function readCurrentSettingsFile(): Partial<OperatorSettingsFile> {
  const file = settingsFile();
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return {};
  if (!before.isFile()) throw new Error("operator settings must be a regular file");
  const raw = fs.readFileSync(file, "utf8");
  const after = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!after || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs
    || before.mtimeNs !== after.mtimeNs || before.size !== after.size) throw new Error("operator settings changed during read");
  return parseSettings(raw);
}

export function readOperatorSettings(): OperatorSettings {
  return { ...cache.read(settingsFile()) };
}

export function legatusDecisionsEnabled(): boolean {
  return readOperatorSettings().legatus?.enabled === true;
}

/** Serialize a decision's final check and commit against switch writes. */
export function withLegatusDecisionSetting<T>(commit: () => T): T {
  return withFileTransactionAttempt(settingsFile(), "operator settings are busy", () => {
    cache.invalidate();
    return commit();
  });
}

export function withLegatusDecisionSettingAsync<T>(commit: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return withFileTransactionAsync(settingsFile(), "operator settings are busy", () => {
    cache.invalidate();
    return commit();
  }, { label: "capacity-governor", signal });
}

export const COMMIT_EMAIL_SETTING_REFUSAL = "The setting that keeps a private email out of commits could not be read, so nothing was committed or published. Repair operator-settings.json in the Delegatus state directory, or remove it and set the option again in the setup guide, then retry.";

/** Decides commits and publication, so it never guesses: an absent setting is
 * the default (off), and one that cannot be read answers with a refusal. The
 * display cache reads both as absent. */
export function commitEmailProtection(): { enabled: boolean; refusal?: undefined } | { enabled?: undefined; refusal: typeof COMMIT_EMAIL_SETTING_REFUSAL } {
  try {
    const { protectCommitEmail } = readCurrentSettingsFile();
    if (protectCommitEmail === undefined) return { enabled: false };
    const setting = switchOf(protectCommitEmail);
    return setting ? { enabled: setting.value } : { refusal: COMMIT_EMAIL_SETTING_REFUSAL };
  } catch {
    return { refusal: COMMIT_EMAIL_SETTING_REFUSAL };
  }
}

/** The operator's interface language, or null until a client has reported it. */
export function operatorLocale(): OperatorLocale | null {
  try {
    return readOperatorSettings().locale?.value ?? null;
  } catch {
    return null;
  }
}

/** Legacy installations with no setting start enabled. An unreadable or
 * invalid setting withholds automatic removal authority. */
export function operatorDiskCleanerEnabled(): boolean {
  try {
    const { diskCleaner } = readCurrentSettingsFile();
    return diskCleaner === undefined || switchOf(diskCleaner)?.value === true;
  } catch {
    return false;
  }
}

/** The operator's IANA time zone, or null until a client has reported it. */
export function operatorTimeZone(): string | null {
  try {
    return readOperatorSettings().timeZone?.value ?? null;
  } catch {
    return null;
  }
}

function write(settings: OperatorSettings): boolean {
  const file = settingsFile();
  const body: OperatorSettingsFile = {
    schemaVersion: 1,
    ...(settings.locale ? { locale: settings.locale } : {}),
    ...(settings.timeZone ? { timeZone: settings.timeZone } : {}),
    ...(settings.commitAttribution ? { commitAttribution: settings.commitAttribution } : {}),
    ...(settings.legatus ? { legatus: settings.legatus } : {}),
    ...(settings.diskCleaner ? { diskCleaner: settings.diskCleaner } : {}),
    ...(settings.protectCommitEmail ? { protectCommitEmail: settings.protectCommitEmail } : {}),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeJsonDurably(file, body);
    cache.invalidate();
    return true;
  } catch {
    return false;
  }
}

export interface OperatorSettingsUpdate {
  locale?: OperatorLocale;
  source?: OperatorLocaleSource;
  timeZone?: string;
  commitAttribution?: boolean;
  legatus?: Pick<LegatusSetting, "enabled" | "changedBy">;
  diskCleaner?: boolean;
  protectCommitEmail?: boolean;
}

/**
 * Apply a client's write. A `detected` language never overwrites a `chosen`
 * one: a second device that merely shows its browser's language must not undo
 * the operator's choice. A write that changes nothing keeps its `changedAt`.
 * Null on a failed write.
 */
export function updateOperatorSettings(update: OperatorSettingsUpdate, now: string = new Date().toISOString()): OperatorSettings | null {
  /* Under the file's lock, which an install transfer holds while it writes
     the same file, so neither loses the other's value. */
  try { return withFileTransactionSync(settingsFile(), "operator settings are busy", () => updateLocked(update, now)); }
  catch (error) { if (error instanceof FileTransactionBusyError) return null; throw error; }
}

/** Browser writes can queue behind a transfer. Resolve the update and its author after admission. */
export async function updateOperatorSettingsFromRequest(resolve: () => OperatorSettingsUpdate): Promise<OperatorSettings | null> {
  try {
    return await withFileTransaction(settingsFile(), "operator settings are busy", () => updateLocked(resolve(), new Date().toISOString()));
  } catch (error) {
    if (error instanceof FileTransactionBusyError) return null;
    throw error;
  }
}

function updateLocked(update: OperatorSettingsUpdate, now: string): OperatorSettings | null {
  cache.invalidate();
  let parsed: Partial<OperatorSettingsFile>;
  try { parsed = readCurrentSettingsFile(); }
  catch { return null; }
  const current = settingsOf(parsed);
  if (parsed.diskCleaner !== undefined && !current.diskCleaner && update.diskCleaner === undefined) return null;
  if (parsed.protectCommitEmail !== undefined && !current.protectCommitEmail && update.protectCommitEmail === undefined) return null;
  const next: OperatorSettings = { ...current };
  let changed = false;
  if (update.locale) {
    const source = update.source ?? "chosen";
    const held = current.locale;
    const blocked = source === "detected" && held?.source === "chosen";
    if (!blocked && (held?.value !== update.locale || held.source !== source)) {
      next.locale = { value: update.locale, source, changedAt: held?.value === update.locale ? held.changedAt : now };
      changed = true;
    }
  }
  if (update.timeZone && current.timeZone?.value !== update.timeZone) {
    next.timeZone = { value: update.timeZone, changedAt: now };
    changed = true;
  }
  if (typeof update.commitAttribution === "boolean" && current.commitAttribution?.value !== update.commitAttribution) {
    next.commitAttribution = { value: update.commitAttribution, changedAt: now };
    changed = true;
  }
  if (update.legatus && current.legatus?.enabled !== update.legatus.enabled) {
    // Each switch transition invalidates earlier authority, even at the same clock tick.
    const prior = Date.parse(current.legatus?.changedAt ?? "");
    const changedAt = prior >= Date.parse(now) ? new Date(prior + 1).toISOString() : now;
    next.legatus = { ...update.legatus, changedAt };
    changed = true;
  }
  if (typeof update.diskCleaner === "boolean" && current.diskCleaner?.value !== update.diskCleaner) {
    next.diskCleaner = { value: update.diskCleaner, changedAt: now };
    changed = true;
  }
  if (typeof update.protectCommitEmail === "boolean" && current.protectCommitEmail?.value !== update.protectCommitEmail) {
    next.protectCommitEmail = { value: update.protectCommitEmail, changedAt: now };
    changed = true;
  }
  if (!changed) return current;
  return write(next) ? readOperatorSettings() : null;
}

export function resetOperatorSettingsForTests(): void {
  cache.invalidate();
}
