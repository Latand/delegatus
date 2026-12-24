import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-tick-note-"));
const RESTORE = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, TMPDIR: process.env.TMPDIR, LLV_STATE_DIR: process.env.LLV_STATE_DIR };
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");
process.env.HOME = SANDBOX;
process.env.XDG_CONFIG_HOME = path.join(SANDBOX, "config");
process.env.TMPDIR = path.join(SANDBOX, "tmp");
fs.mkdirSync(process.env.TMPDIR, { recursive: true });

const { applySeatTickSettingsChange, defaultSeatTickSettings, effectiveSeatTickSettings, readSeatTickSettings, seatTickSettingsAfterLapse, writeSeatTickSettings } = await import("./seatTickSettings");
const { removeSeatTickNoteLines, renderSeatTickNote, SEAT_TICK_NOTE_REMOVAL_STALE, seatTickNoteConclusions, seatTickNoteLines, seatTickNoteOrigins } = await import("./seatTickNote");
import type { SeatTickSettings, SeatTickSettingsActor, SeatTickSettingsChange } from "./seatTickSettings";

/* #5047: where each line of the standing note came from. */

const PROJECT = "viewer";
const AT = "2026-12-23T10:00:00.000Z";
const LATER = "2026-12-24T09:00:00.000Z";
const seatOf = (seatEpoch: number): SeatTickSettingsActor => ({ kind: "manager", conversationId: `conversation_seat_${seatEpoch}`, project: PROJECT, seatEpoch });
const OPERATOR: SeatTickSettingsActor = { kind: "gateway", conversationId: null, project: null, seatEpoch: null };
const BAN = "The permission to rent a GPU is used up.";
const LEGACY = "lane one: waiting on CI\n\nDo not touch the billing lane.";

function changed(current: SeatTickSettings, change: SeatTickSettingsChange, actor: SeatTickSettingsActor, at = AT): SeatTickSettings {
  const applied = applySeatTickSettingsChange(current, change, { at, actor });
  if (!applied.ok) throw new Error(applied.error);
  return applied.settings;
}
const stored = () => {
  const directory = path.join(SANDBOX, "settings", crypto.randomUUID());
  fs.mkdirSync(directory, { recursive: true });
  return path.join(directory, "seat-tick-settings.json");
};
afterAll(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  for (const [key, value] of Object.entries(RESTORE)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

test("a seat's own ban is recorded as its conclusion, survives a successor's edit, and the operator takes it out", () => {
  const written = changed(defaultSeatTickSettings(PROJECT), { monitorPrompt: `lane one: waiting on CI\n${BAN}` }, seatOf(7));
  expect(written.monitorPrompt).toBe(`lane one: waiting on CI\n${BAN}`);
  expect(seatTickNoteConclusions(written).map(line => line.text)).toEqual(["lane one: waiting on CI", BAN]);
  // The successor rewrites one line of the note it inherited: the ban stays the elder seat's.
  const inherited = changed(written, { monitorPrompt: `lane one: merged\n${BAN}` }, seatOf(8), LATER);
  const ban = seatTickNoteConclusions(inherited).find(line => line.text === BAN)!;
  expect(ban).toMatchObject({ index: 1, origin: "conclusion", at: AT, author: { kind: "manager", seatEpoch: 7 } });
  expect(seatTickNoteLines(inherited)[0]).toMatchObject({ at: LATER, author: { seatEpoch: 8 } });
  const wake = renderSeatTickNote(inherited)!.split("\n");
  expect(wake).toHaveLength(4);
  expect(wake[wake.indexOf(BAN) - 1]).toContain("seat epoch 7, 2026-12-23");
  const removed = changed(inherited, { removeNoteLines: [{ index: ban.index, text: ban.text, at: ban.at }] }, OPERATOR, LATER);
  expect(removed.monitorPrompt).toBe("lane one: merged");
  expect(renderSeatTickNote(removed)).not.toContain(BAN);
});

test("an order or a decision needs its source; what the operator writes is the operator's", () => {
  const base = defaultSeatTickSettings(PROJECT);
  for (const noteOrigin of ["operator", "decision"] as const) {
    expect(applySeatTickSettingsChange(base, { monitorPrompt: BAN, noteOrigin }, { at: AT, actor: seatOf(7) }).ok).toBe(false);
    expect(applySeatTickSettingsChange(base, { monitorPrompt: BAN, noteOrigin, noteSource: "   " }, { at: AT, actor: seatOf(7) }).ok).toBe(false);
    const named = changed(base, { monitorPrompt: BAN, noteOrigin, noteSource: "message of 23 December" }, seatOf(7));
    expect(seatTickNoteLines(named)).toEqual([{ text: BAN, author: seatOf(7), at: AT, origin: noteOrigin, source: "message of 23 December" }]);
    expect(seatTickNoteConclusions(named)).toEqual([]);
    expect(renderSeatTickNote(named)).toContain("message of 23 December");
  }
  for (const bad of [{ noteOrigin: "ban" as never }, { noteSource: 7 as never }, { noteOrigin: "decision" as const, noteSource: "x".repeat(201) }]) {
    expect(applySeatTickSettingsChange(base, { monitorPrompt: BAN, ...bad }, { at: AT, actor: seatOf(7) }).ok).toBe(false);
  }
  // An origin describes lines the same call writes.
  expect(applySeatTickSettingsChange(base, { noteOrigin: "conclusion" }, { at: AT, actor: seatOf(7) }).ok).toBe(false);
  expect(applySeatTickSettingsChange(changed(base, { monitorPrompt: BAN }, seatOf(7)), { monitorPrompt: null, noteOrigin: "conclusion" }, { at: AT, actor: seatOf(7) }).ok).toBe(false);
  expect(seatTickNoteLines(changed(base, { monitorPrompt: BAN }, OPERATOR))[0]).toMatchObject({ origin: "operator", author: { kind: "gateway" } });
  // The operator's root agent session is not the operator's hand.
  expect(seatTickNoteLines(changed(base, { monitorPrompt: BAN }, { ...OPERATOR, conversationId: "conversation_root" }))[0]).toMatchObject({ origin: "conclusion" });
  // Nobody proved who wrote it: no origin is claimed for it.
  expect(seatTickNoteLines(changed(base, { monitorPrompt: BAN }, { ...OPERATOR, kind: "unidentified" }))[0]).toMatchObject({ origin: null });
});

test("a note stored as one text reads, wakes and saves exactly as before", () => {
  const legacy: SeatTickSettings = { ...defaultSeatTickSettings(PROJECT), monitorPrompt: LEGACY, updatedAt: AT, setBy: seatOf(6) };
  const file = stored();
  writeSeatTickSettings(PROJECT, legacy, file);
  const read = readSeatTickSettings(PROJECT, file);
  expect(read).toEqual(legacy);
  expect(renderSeatTickNote(read)).toBe(LEGACY);
  expect(seatTickNoteOrigins(read)).toEqual([]);
  expect(seatTickNoteConclusions(read)).toEqual([]);
  // Another setting changes nothing about it.
  const faster = changed(read, { wakeIntervalMinutes: 20, reason: "watch the release" }, OPERATOR, LATER);
  expect(faster.monitorPrompt).toBe(LEGACY);
  expect(faster.monitorPromptLines).toBeUndefined();
  // A new line gets its origin, and the older ones claim none.
  const appended = changed(read, { monitorPrompt: `${LEGACY}\n${BAN}` }, seatOf(7), LATER);
  expect(appended.monitorPrompt).toBe(`${LEGACY}\n${BAN}`);
  expect(seatTickNoteLines(appended).map(line => line.origin)).toEqual([null, null, null, "conclusion"]);
});

test("a note another release rewrote keeps every word and claims no origin", () => {
  const file = stored();
  const current = changed(defaultSeatTickSettings(PROJECT), { monitorPrompt: `one\n${BAN}` }, seatOf(7));
  writeSeatTickSettings(PROJECT, current, file);
  expect(readSeatTickSettings(PROJECT, file)).toEqual(current);
  // The older release replaces the text, with or without dropping the field it does not know.
  for (const extra of [{}, { monitorPromptLines: undefined }]) {
    writeSeatTickSettings(PROJECT, { ...current, monitorPrompt: `one, moved\n${BAN}`, ...extra }, file);
    const read = readSeatTickSettings(PROJECT, file);
    expect(read.monitorPrompt).toBe(`one, moved\n${BAN}`);
    expect(seatTickNoteLines(read).every(line => line.origin === null && line.author === null)).toBe(true);
    expect(renderSeatTickNote(read)).toBe(`one, moved\n${BAN}`);
  }
  for (const damaged of ["text", [null], [{ text: `one\n${BAN}` }], [{ text: "one", author: { kind: "king" }, at: AT, origin: "operator" }, { text: BAN, author: null, at: null, origin: null }]]) {
    writeSeatTickSettings(PROJECT, { ...current, monitorPromptLines: damaged as never }, file);
    expect(readSeatTickSettings(PROJECT, file).monitorPrompt).toBe(`one\n${BAN}`);
    expect(renderSeatTickNote(readSeatTickSettings(PROJECT, file))).toBe(`one\n${BAN}`);
  }
});

test("origins survive a schedule's expiry and the reading a check makes", () => {
  const noted = changed(defaultSeatTickSettings(PROJECT), { monitorPrompt: BAN }, seatOf(7));
  const timed = changed(noted, { wakeIntervalMinutes: 20, reason: "watch the release", until: LATER }, OPERATOR);
  const now = Date.parse(LATER);
  for (const effective of [effectiveSeatTickSettings(noted, now, 3_600_000), effectiveSeatTickSettings(timed, now - 1, 3_600_000), effectiveSeatTickSettings(timed, now, 3_600_000)]) {
    expect(seatTickNoteLines(effective)).toEqual(seatTickNoteLines(noted));
  }
  expect(seatTickNoteLines(seatTickSettingsAfterLapse(PROJECT, effectiveSeatTickSettings(timed, now, 3_600_000)))).toEqual(seatTickNoteLines(noted));
});

test("a removal names a stored line exactly, and only the operator makes one", () => {
  const twice = changed(defaultSeatTickSettings(PROJECT), { monitorPrompt: `${BAN}\nkeep\n${BAN}` }, seatOf(7));
  const last = { index: 2, text: BAN, at: AT };
  for (const actor of [seatOf(7), { ...OPERATOR, kind: "agent" as const }, { ...OPERATOR, kind: "unidentified" as const }]) {
    expect(applySeatTickSettingsChange(twice, { removeNoteLines: [last] }, { at: LATER, actor }).ok).toBe(false);
  }
  for (const stale of [{ ...last, index: 1 }, { ...last, index: 9 }, { ...last, at: LATER }, { ...last, at: null }, { ...last, text: "keep" }]) {
    expect(applySeatTickSettingsChange(twice, { removeNoteLines: [stale] }, { at: LATER, actor: OPERATOR })).toEqual({ ok: false, error: SEAT_TICK_NOTE_REMOVAL_STALE });
  }
  expect(removeSeatTickNoteLines(twice, [last, last])).toEqual({ ok: false, error: SEAT_TICK_NOTE_REMOVAL_STALE });
  for (const malformed of [[], null, "x", [null], [{ text: BAN }]]) expect(removeSeatTickNoteLines(twice, malformed).ok).toBe(false);
  expect(applySeatTickSettingsChange(twice, { removeNoteLines: [last], monitorPrompt: "other" }, { at: LATER, actor: OPERATOR }).ok).toBe(false);
  expect(changed(twice, { removeNoteLines: [last] }, OPERATOR, LATER).monitorPrompt).toBe(`${BAN}\nkeep`);
  // The last line that says anything takes the note with it.
  const alone = changed(defaultSeatTickSettings(PROJECT), { monitorPrompt: BAN }, seatOf(7));
  const cleared = changed(alone, { removeNoteLines: [{ index: 0, text: BAN, at: AT }] }, OPERATOR, LATER);
  expect(cleared.monitorPrompt).toBeNull();
  expect(cleared.monitorPromptLines).toBeUndefined();
});

test("a note copied back off a wake stores its text without the origin labels", () => {
  const noted = changed(changed(defaultSeatTickSettings(PROJECT), { monitorPrompt: "ledger" }, seatOf(6)),
    { monitorPrompt: `ledger\n${BAN}` }, seatOf(7), LATER);
  const copied = changed(noted, { monitorPrompt: `${renderSeatTickNote(noted)}\nnext` }, seatOf(8), LATER);
  expect(copied.monitorPrompt).toBe(`ledger\n${BAN}\nnext`);
  expect(seatTickNoteLines(copied).map(line => line.author?.seatEpoch)).toEqual([6, 7, 8]);
  expect(seatTickNoteOrigins(copied).map(run => run.lines)).toEqual(["0", "1", "2"]);
});
