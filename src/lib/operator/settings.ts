import fs from "node:fs";
import path from "node:path";

import { cachedJsonFile } from "@/lib/state/cachedJsonFile";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { statePath } from "@/lib/configDir";
import { FileTransactionBusyError, withFileTransactionAttempt, withFileTransactionSync } from "@/lib/state/fileTransaction";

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

export interface OperatorSettings {
  locale: OperatorLocaleSetting | null;
  timeZone: OperatorTimeZoneSetting | null;
  commitAttribution: CommitAttributionSetting | null;
  legatus: LegatusSetting | null;
}

interface OperatorSettingsFile {
  schemaVersion: 1;
  locale?: OperatorLocaleSetting;
  timeZone?: OperatorTimeZoneSetting;
  commitAttribution?: CommitAttributionSetting;
  legatus?: LegatusSetting;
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

function commitAttributionOf(value: unknown): CommitAttributionSetting | null {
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

function decodeSettings(raw: string | null): OperatorSettings {
  const empty: OperatorSettings = { locale: null, timeZone: null, commitAttribution: null, legatus: null };
  try {
    const parsed = JSON.parse(raw ?? "") as Partial<OperatorSettingsFile>;
    if (parsed.schemaVersion === 1) return { locale: localeOf(parsed.locale), timeZone: timeZoneOf(parsed.timeZone),
      commitAttribution: commitAttributionOf(parsed.commitAttribution), legatus: legatusOf(parsed.legatus) };
  } catch { /* An absent or unreadable opt-in stays off. */ }
  return empty;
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

/** The operator's interface language, or null until a client has reported it. */
export function operatorLocale(): OperatorLocale | null {
  try {
    return readOperatorSettings().locale?.value ?? null;
  } catch {
    return null;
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
  try { return withFileTransactionSync(settingsFile(), "operator settings are busy", () => { cache.invalidate(); return updateLocked(update, now); }); }
  catch (error) { if (error instanceof FileTransactionBusyError) return null; throw error; }
}

function updateLocked(update: OperatorSettingsUpdate, now: string): OperatorSettings | null {
  const current = readOperatorSettings();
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
    next.legatus = { ...update.legatus, changedAt: now };
    changed = true;
  }
  if (!changed) return current;
  return write(next) ? readOperatorSettings() : null;
}

export function resetOperatorSettingsForTests(): void {
  cache.invalidate();
}
