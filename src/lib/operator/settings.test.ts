import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { commitEmailProtectionEnabled, operatorDiskCleanerEnabled, operatorLocale, operatorTimeZone, readOperatorSettings, resetOperatorSettingsForTests, updateOperatorSettings } from "./settings";

/* docs/design/orchestrator-reports.md §4.2: one server-side operator setting
   the client writes, and every agent-facing surface reads. */

let sandbox = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-operator-settings-"));
  process.env.LLV_STATE_DIR = sandbox;
  resetOperatorSettingsForTests();
});
afterEach(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test("nothing is known until a client reports it", () => {
  expect(operatorLocale()).toBeNull();
  expect(operatorTimeZone()).toBeNull();
  expect(readOperatorSettings()).toEqual({ locale: null, timeZone: null, commitAttribution: null, legatus: null, diskCleaner: null, protectCommitEmail: null });
  expect(commitEmailProtectionEnabled()).toBe(false);
});

test("a chosen language and a time zone are stored and read back", () => {
  updateOperatorSettings({ locale: "uk", source: "chosen", timeZone: "Europe/Kyiv" }, "2026-09-25T10:00:00.000Z");
  expect(operatorLocale()).toBe("uk");
  expect(operatorTimeZone()).toBe("Europe/Kyiv");
  expect(readOperatorSettings().locale).toEqual({ value: "uk", source: "chosen", changedAt: "2026-09-25T10:00:00.000Z" });
  expect(fs.statSync(path.join(sandbox, "operator-settings.json")).mode & 0o777).toBe(0o600);
});

test("a detected language never overwrites a chosen one, and a chosen one replaces a detected one", () => {
  updateOperatorSettings({ locale: "en", source: "detected" }, "2026-09-25T10:00:00.000Z");
  expect(operatorLocale()).toBe("en");
  updateOperatorSettings({ locale: "uk", source: "chosen" }, "2026-09-25T10:05:00.000Z");
  expect(operatorLocale()).toBe("uk");
  updateOperatorSettings({ locale: "en", source: "detected" }, "2026-09-25T10:10:00.000Z");
  expect(readOperatorSettings().locale).toEqual({ value: "uk", source: "chosen", changedAt: "2026-09-25T10:05:00.000Z" });
  /* The last choice wins, from any device. */
  updateOperatorSettings({ locale: "en", source: "chosen" }, "2026-09-25T10:15:00.000Z");
  expect(operatorLocale()).toBe("en");
});

test("a malformed file reads as nothing set", () => {
  fs.writeFileSync(path.join(sandbox, "operator-settings.json"), "{ not json");
  expect(operatorLocale()).toBeNull();
  fs.writeFileSync(path.join(sandbox, "operator-settings.json"), JSON.stringify({ schemaVersion: 1, locale: { value: "de", source: "chosen", changedAt: "x" } }));
  resetOperatorSettingsForTests();
  expect(operatorLocale()).toBeNull();
});

test("an older settings file can carry unknown keys", () => {
  const locale = { value: "uk", source: "chosen", changedAt: "2026-09-25T10:00:00.000Z" } as const;
  fs.writeFileSync(path.join(sandbox, "operator-settings.json"), JSON.stringify({
    schemaVersion: 1,
    locale,
    legacyExtension: { enabled: true },
  }));
  expect(readOperatorSettings()).toEqual({ locale, timeZone: null, commitAttribution: null, legatus: null, diskCleaner: null, protectCommitEmail: null });
  expect(commitEmailProtectionEnabled()).toBe(false);
});

test("only an explicit boolean opt-in activates commit email protection", () => {
  const changedAt = "2026-11-26T16:10:00Z";
  fs.writeFileSync(path.join(sandbox, "operator-settings.json"), JSON.stringify({
    schemaVersion: 1, protectCommitEmail: { value: "true", changedAt },
  }));
  expect(commitEmailProtectionEnabled()).toBe(false);
  expect(updateOperatorSettings({ protectCommitEmail: true }, changedAt)?.protectCommitEmail).toEqual({ value: true, changedAt });
  resetOperatorSettingsForTests();
  updateOperatorSettings({ commitAttribution: false, locale: "uk" });
  expect(commitEmailProtectionEnabled()).toBe(true);
  expect(readOperatorSettings().protectCommitEmail).toEqual({ value: true, changedAt });
  updateOperatorSettings({ protectCommitEmail: false }, changedAt);
  expect(commitEmailProtectionEnabled()).toBe(false);
});

test("reads copy the outer settings while retaining the cached nested values", () => {
  updateOperatorSettings({ locale: "uk", timeZone: "Europe/Kyiv" }, "2026-10-01T00:00:00Z");
  const first = readOperatorSettings();
  const second = readOperatorSettings();
  expect(second).not.toBe(first);
  expect(second.locale).toBe(first.locale);
  expect(second.timeZone).toBe(first.timeZone);
  first.locale = null;
  expect(operatorLocale()).toBe("uk");
});

test("a same-size same-mtime replacement changes the locale without a reset", () => {
  const file = path.join(sandbox, "operator-settings.json");
  const replacement = path.join(sandbox, "replacement.json");
  const body = (value: string) => JSON.stringify({ schemaVersion: 1, locale: { value, source: "chosen", changedAt: "2026-10-01T00:00:00Z" } });
  const stamp = new Date("2026-10-01T00:00:00Z");
  fs.writeFileSync(file, body("en"));
  fs.utimesSync(file, stamp, stamp);
  expect(operatorLocale()).toBe("en");
  fs.writeFileSync(replacement, body("uk"));
  fs.utimesSync(replacement, stamp, stamp);
  fs.renameSync(replacement, file);
  expect(operatorLocale()).toBe("uk");
});

test("a saved opt-out survives independent language and time zone writes", () => {
  const changedAt = "2026-11-26T16:10:00Z";
  expect(updateOperatorSettings({ commitAttribution: false }, changedAt)?.commitAttribution).toEqual({ value: false, changedAt });
  resetOperatorSettingsForTests();
  updateOperatorSettings({ locale: "uk", timeZone: "Europe/Kyiv" });
  updateOperatorSettings({ commitAttribution: false }, "2026-11-26T16:20:00Z");
  expect(readOperatorSettings().commitAttribution).toEqual({ value: false, changedAt });
});

test("the disk cleaner switch is on until the operator turns it off, and is read live", () => {
  expect(operatorDiskCleanerEnabled()).toBeTrue();
  updateOperatorSettings({ diskCleaner: false }, "2026-11-30T14:00:00.000Z");
  expect(operatorDiskCleanerEnabled()).toBeFalse();
  expect(readOperatorSettings().diskCleaner).toEqual({ value: false, changedAt: "2026-11-30T14:00:00.000Z" });
  /* Another process, such as the sweep helper, reads the file it was written to. */
  fs.writeFileSync(path.join(sandbox, "operator-settings.json"),
    JSON.stringify({ schemaVersion: 1, diskCleaner: { value: true, changedAt: "2026-11-30T14:05:00.000Z" } }));
  expect(operatorDiskCleanerEnabled()).toBeTrue();
});
