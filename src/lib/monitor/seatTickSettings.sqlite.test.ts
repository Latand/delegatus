import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { recordRevision } from "@/lib/mcp/listAnswers";
import { resetLegacyDocumentStoresForTests } from "@/lib/state/legacyDocumentStore";
import { readStateCollectionRevision, readStateCollectionRows, readStateImport } from "@/lib/state/sqliteStateStore";

import {
  changeSeatTickSettings,
  checkpointSeatTickSettingsRollbackMirrorForDemotion,
  defaultSeatTickSettings,
  effectiveSeatTickSettings,
  importLegacySeatTickSettings,
  readSeatTickSettings,
  readSeatTickSettingsFile,
  readTurboSettings,
  updateTurboEpisode,
  writeSeatTickSettings,
  type SeatTickSettings,
} from "./seatTickSettings";
import { changeTurbo, turboCreditExempt, turboEpisodeKey, turboMandate } from "./turbo";
import type { TurboCredits, TurboSetting } from "./turbo";
import { authorizeTurboTier } from "./turboRuntime";

/* #1870 slice 5: per-project tick settings live in the `seat_tick_settings`
   collection of the `state.sqlite` beside `seat-tick-settings.json`. Every
   case runs in its own mkdtemp state directory, never the live one. */

let sandbox = "";
let file = "";
const saved = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_SEAT_TICK_SETTINGS_FILE: process.env.LLV_SEAT_TICK_SETTINGS_FILE };

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-tick-settings-sqlite-"));
  process.env.LLV_STATE_DIR = sandbox;
  delete process.env.LLV_SEAT_TICK_SETTINGS_FILE;
  file = path.join(sandbox, "seat-tick-settings.json");
});

afterEach(() => {
  setSystemTime();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetLegacyDocumentStoresForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const db = () => path.join(sandbox, "state.sqlite");
const kept = (prefix: string) => fs.readdirSync(sandbox).filter((name) => name.startsWith(prefix));

const QUIET: SeatTickSettings = {
  project: "repo-alpha",
  enabled: false,
  wakeIntervalMinutes: null,
  reason: "nothing here until the release lands",
  monitorPrompt: "watch the release lane",
  until: null,
  updatedAt: "2026-09-22T09:00:00.000Z",
  setBy: { kind: "manager", conversationId: "conversation_seat", project: "repo-alpha", seatEpoch: 3 },
  instructionLines: [{ text: "nothing here until the release lands", author: null, at: null }],
};

function seedLegacy(): void {
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, projects: { "repo-alpha": { ...QUIET, instructionLines: undefined } } }, null, 2)}\n`);
}

function writeJson(filePath: string, value: unknown): void {
  fs.rmSync(filePath, { recursive: true, force: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

describe("import once", () => {
  test("the first touch imports every project's row, keeps the file and leaves a tombstone", () => {
    seedLegacy();

    expect(readSeatTickSettings("repo-alpha")).toEqual(QUIET);
    expect(readStateImport(db(), "seat_tick_settings")).toMatchObject({ sourceName: "seat-tick-settings.json", rowCount: 1, gap: null });
    expect(fs.statSync(file).isDirectory()).toBe(true);
    expect(kept("seat-tick-settings.json.imported-")).toHaveLength(1);

    resetLegacyDocumentStoresForTests();
    expect(importLegacySeatTickSettings().state).toBe("already-imported");
    expect(readSeatTickSettingsFile()).toEqual({ "repo-alpha": QUIET });
  });
});

describe("revision", () => {
  test("the imported row revision includes its explicit unknown line attribution", () => {
    seedLegacy();
    const before = recordRevision(QUIET);

    expect(recordRevision(readSeatTickSettings("repo-alpha"))).toBe(before);
  });

  test("a write bumps the collection once and touches only its own project's row", () => {
    seedLegacy();
    readSeatTickSettings("repo-alpha");
    const revision = readStateCollectionRevision(db(), "seat_tick_settings");

    writeSeatTickSettings("repo-beta", { ...defaultSeatTickSettings("repo-beta"), monitorPrompt: "beta note", updatedAt: "2026-09-22T10:00:00.000Z" });
    expect(readStateCollectionRevision(db(), "seat_tick_settings")).toBe(revision! + 1);
    expect(readSeatTickSettings("repo-alpha")).toEqual(QUIET);

    /* Writing a row exactly as it stands is not a change. */
    writeSeatTickSettings("repo-alpha", QUIET);
    expect(readStateCollectionRevision(db(), "seat_tick_settings")).toBe(revision! + 1);
  });
});

describe("corrupted sources", () => {
  test("a NUL-filled settings file imports as a gap and every project reads its defaults", () => {
    fs.writeFileSync(file, Buffer.alloc(512, 0));

    expect(readSeatTickSettings("repo-alpha")).toEqual(defaultSeatTickSettings("repo-alpha"));
    expect(readStateImport(db(), "seat_tick_settings")?.gap).toBe("legacy-unreadable");
    expect(kept("seat-tick-settings.json.unreadable-")).toHaveLength(1);
  });

  test("a corrupted file that reappears after the import never overwrites the database", () => {
    seedLegacy();
    readSeatTickSettings("repo-alpha");
    fs.rmSync(file, { recursive: true, force: true });
    fs.writeFileSync(file, "{ truncated");

    importLegacySeatTickSettings(file, { reconcile: true });
    resetLegacyDocumentStoresForTests();
    expect(readSeatTickSettings("repo-alpha")).toEqual(QUIET);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });
});

describe("rollback mirror", () => {
  test("a rollback release's change to a project folds back on roll-forward", () => {
    seedLegacy();
    readSeatTickSettings("repo-alpha");
    checkpointSeatTickSettingsRollbackMirrorForDemotion();
    const mirror = JSON.parse(fs.readFileSync(file, "utf8")) as { version: number; projects: Record<string, SeatTickSettings> };
    expect(mirror.projects["repo-alpha"]).toEqual(QUIET);

    const restored = { ...defaultSeatTickSettings("repo-alpha"), updatedAt: "2026-09-22T11:00:00.000Z" };
    writeJson(file, { version: 1, projects: { "repo-alpha": restored } });
    expect(importLegacySeatTickSettings(file, { reconcile: true }).incident?.kind).toBe("legacy-reconciled");
    resetLegacyDocumentStoresForTests();

    expect(readSeatTickSettings("repo-alpha")).toEqual(restored);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  test("a row SQLite changed after the mirror is kept over the rollback release's older one", () => {
    seedLegacy();
    readSeatTickSettings("repo-alpha");
    checkpointSeatTickSettingsRollbackMirrorForDemotion();
    const newer = { ...QUIET, reason: "still quiet, now for the migration", instructionLines: [{ text: "still quiet, now for the migration", author: null, at: null }] };
    /* A new-code MCP process writes during the rollback window. */
    writeSeatTickSettings("repo-alpha", newer);
    writeJson(file, { version: 1, projects: { "repo-alpha": { ...QUIET, enabled: true, reason: null } } });

    const outcome = importLegacySeatTickSettings(file, { reconcile: true });
    expect(outcome.incident?.summary?.conflicts).toEqual(["p:repo-alpha"]);
    resetLegacyDocumentStoresForTests();
    expect(readSeatTickSettings("repo-alpha")).toEqual(newer);
  });
});

test("auto-rotation survives a SQLite round trip beside legacy rows that remain off", () => {
  const project = "auto-rotation-fixture";
  const row = { ...defaultSeatTickSettings(project), autoRotate: { enabled: true, thresholdPercent: 60, updatedAt: "2026-10-09T03:00:00.000Z",
    setBy: { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null }, why: null } };
  writeSeatTickSettings(project, row, file);
  expect(readSeatTickSettings(project, file)).toEqual(row);
  expect(readSeatTickSettings("old-fixture-row", file).autoRotate).toBeUndefined();
});


test("legacy text never inherits the last row editor's operator attribution", () => {
  const legacy = { ...QUIET, instructionLines: undefined, reason: "  Legacy first line.\nLegacy second line.  ", setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } };
  fs.writeFileSync(file, JSON.stringify({ version: 1, projects: { "repo-alpha": legacy } }));
  const read = readSeatTickSettings("repo-alpha");
  expect(read.instructionLines).toEqual(legacy.reason.split("\n").map(text => ({ text, author: null, at: null })));
  checkpointSeatTickSettingsRollbackMirrorForDemotion();
  const mirrored = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(mirrored.projects["repo-alpha"].instructionLines).toEqual(read.instructionLines);
});


test("an existing SQLite row migrates unknown lines across a real process restart", () => {
  writeSeatTickSettings("repo-alpha", QUIET);
  // Reproduce a row committed by the previous release, bypassing the new writer.
  const database = new Database(db());
  database.query("UPDATE state_rows SET value_json = ? WHERE collection = ? AND row_key = ?")
    .run(JSON.stringify({ key: "p:repo-alpha", value: { ...QUIET, instructionLines: undefined, setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } }), "seat_tick_settings", "p:repo-alpha");
  database.close();
  const child = Bun.spawnSync([process.execPath, "-e", `import { readSeatTickSettings } from "./src/lib/monitor/seatTickSettings"; console.log(JSON.stringify(readSeatTickSettings("repo-alpha")));`], {
    cwd: process.cwd(), env: { ...process.env, LLV_SEAT_TICK_SETTINGS_FILE: file }, stdout: "pipe", stderr: "pipe",
  });
  expect(child.exitCode).toBe(0);
  const read = JSON.parse(child.stdout.toString());
  expect(read.instructionLines).toEqual([{ text: QUIET.reason, author: null, at: null }]);
  expect(read.reason).toBe(QUIET.reason);
});


test("old copied metadata cannot attribute changed text to the operator", () => {
  const operator = { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null };
  writeSeatTickSettings("repo-alpha", { ...QUIET, reason: "Changed by an older writer.", instructionLines: [{ text: "Old operator wording.", author: operator, at: "2026-10-01T12:00:00.000Z" }] });
  expect(readSeatTickSettings("repo-alpha").instructionLines).toEqual([{ text: "Changed by an older writer.", author: null, at: null }]);
});

const TURBO_PROJECT = "repo-turbo-fixture";
const TURBO_START = "2026-10-23T10:00:00.000Z";
const TURBO_EDIT = "2026-10-23T11:00:00.000Z";
const FIXED_UNTIL = "2026-10-23T12:00:00.000Z";
const EPISODE_UNTIL = "2026-10-23T18:00:00.000Z";
const OPERATOR = { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null };

function seedLinkedTurbo(autonomyStart = TURBO_START) {
  const simultaneous = autonomyStart === TURBO_START;
  if (!simultaneous) {
    setSystemTime(new Date(autonomyStart));
    const started = changeSeatTickSettings(TURBO_PROJECT, { autonomy: { enabled: true } }, { at: autonomyStart, actor: OPERATOR }, file);
    if (!started.ok) throw new Error(started.error);
  }
  setSystemTime(new Date(TURBO_START));
  const started = changeSeatTickSettings(TURBO_PROJECT, {
    ...(simultaneous ? { autonomy: { enabled: true } } : {}),
    turbo: { enabled: true, hours: "episode", credits: true, creditAccounts: ["acct-a"] },
  }, { at: TURBO_START, actor: OPERATOR, turbo: { allowedAccounts: ["acct-a"], plan: [
    { accountId: "acct-a", label: "Account A", plan: "pro", tiers: { fixture: "priority" }, hadCredits: true },
  ] } }, file);
  if (!started.ok) throw new Error(started.error);
  updateTurboEpisode(TURBO_PROJECT, TURBO_START, episode => ({ ...episode, switches: [
    { conversationId: "conversation_fixture", accountId: "acct-a", model: "fixture", from: "default", to: "priority", state: "switched", at: TURBO_START },
  ] }), file);
  setSystemTime(new Date(TURBO_EDIT));
  const rows = readStateCollectionRows(db(), "seat_tick_settings") as { key: string; value: SeatTickSettings }[];
  return rows.find(row => row.key === `p:${TURBO_PROJECT}`)!.value;
}

/** Save the wire shape from a writer that preserves fields it does not interpret. */
function commitRollbackRow(row: SeatTickSettings, project = row.project) {
  const key = `p:${project}`;
  const database = new Database(db());
  try {
    expect(database.query("UPDATE state_rows SET value_json = ? WHERE collection = ? AND row_key = ?")
      .run(JSON.stringify({ key, value: row }), "seat_tick_settings", key).changes).toBe(1);
  } finally { database.close(); }
  resetLegacyDocumentStoresForTests();
}

test.each(["stopped", "replaced"])("roll-forward refuses Turbo when its autonomy episode was %s and keeps restoration work", state => {
  const raw = seedLinkedTurbo();
  expect(turboCreditExempt(readTurboSettings(TURBO_PROJECT).turbo, "acct-a", Date.now())).toBe(true);
  const autonomy = raw.autonomy!;
  const stopped = { ...autonomy, enabled: false, endedAt: TURBO_EDIT, endReason: "turned-off" as const, updatedAt: TURBO_EDIT };
  const rolledBack = state === "stopped" ? { ...raw, autonomy: stopped } : {
    ...raw, autonomy: { ...autonomy, startedAt: TURBO_EDIT, updatedAt: TURBO_EDIT }, autonomyHistory: [stopped],
  };
  commitRollbackRow(rolledBack);
  const episode = readTurboSettings(TURBO_PROJECT).turbo;
  expect(episode).toMatchObject({ enabled: false, startedAt: TURBO_START, endedAt: TURBO_EDIT,
    credits: { approved: false }, switches: [{ state: "switched", from: "default" }] });
  expect(readSeatTickSettings(TURBO_PROJECT).turbo).toEqual(episode!);
  expect(readSeatTickSettingsFile()[TURBO_PROJECT]?.turbo).toEqual(episode!);
  const effective = effectiveSeatTickSettings(rolledBack, Date.now(), 3_600_000);
  expect(effective.turbo?.enabled).toBe(false);
  expect(turboMandate(effective.turbo, Date.now())).toEqual([]);
  expect(turboCreditExempt(episode, "acct-a", Date.now())).toBe(false);
  expect(() => authorizeTurboTier(TURBO_PROJECT, `turbo:${TURBO_START}`, "conversation_fixture")).toThrow("Turbo episode ended");
  expect(updateTurboEpisode(TURBO_PROJECT, TURBO_START, current => {
    expect(current.enabled).toBe(false);
    return { ...current, revertedAt: TURBO_EDIT };
  })?.revertedAt).toBe(TURBO_EDIT);
});

test("roll-forward refuses a successor's copied Turbo and credit grant", () => {
  const raw = seedLinkedTurbo();
  const successor = "repo-successor-fixture";
  writeSeatTickSettings(successor, defaultSeatTickSettings(successor), file);
  commitRollbackRow({ ...raw, project: successor, turboHistory: [raw.turbo!] });

  expect(effectiveSeatTickSettings({ ...raw, project: successor }, Date.now(), 3_600_000).turbo).toBeNull();
  expect(readSeatTickSettings(successor).turbo).toBeUndefined();
  expect(readSeatTickSettingsFile()[successor]?.turbo).toBeUndefined();
  expect(readTurboSettings(successor)).toMatchObject({ turbo: undefined, turboHistory: [] });
  expect(turboCreditExempt(readTurboSettings(successor).turbo, "acct-a", Date.now())).toBe(false);
  expect(() => authorizeTurboTier(successor, `turbo:${TURBO_START}`, "conversation_fixture")).toThrow("Turbo episode ended");
  expect(updateTurboEpisode(successor, TURBO_START, () => { throw new Error("foreign restoration work"); })).toBeNull();
  expect(turboCreditExempt(readTurboSettings(TURBO_PROJECT).turbo, "acct-a", Date.now())).toBe(true);
  const enabled = changeSeatTickSettings(successor, { turbo: { enabled: true } }, { at: TURBO_EDIT, actor: OPERATOR }, file);
  expect(enabled).toMatchObject({ ok: true, settings: { turbo: { startedAt: TURBO_EDIT,
    autonomyEpisode: { project: successor }, credits: { approved: false }, switches: [] } } });
});

test("rollback fixed shortening with a snapshot keeps its deadline through later saves", () => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  commitRollbackRow({ ...raw, turbo: { ...turbo, until: FIXED_UNTIL, updatedAt: TURBO_EDIT } });

  expect(readTurboSettings(TURBO_PROJECT).turbo?.autonomyEpisode).toBeUndefined();
  for (const change of [{ monitorPrompt: "Check the queue." }, { autonomy: { hours: 9 } }]) {
    const saved = changeSeatTickSettings(TURBO_PROJECT, change, { at: TURBO_EDIT, actor: OPERATOR }, file);
    expect(saved).toMatchObject({ ok: true, settings: { turbo: { enabled: true, startedAt: TURBO_START, until: FIXED_UNTIL } } });
  }
  const row = readSeatTickSettings(TURBO_PROJECT);
  expect(row.autonomy?.until).toBe("2026-10-23T20:00:00.000Z");
  expect(row.turbo?.autonomyEpisode).toBeUndefined();
  expect(effectiveSeatTickSettings(row, Date.parse(FIXED_UNTIL), 3_600_000).turbo?.enabled).toBe(false);
});

test.each([
  { choice: "two hours", until: "2026-10-23T13:00:00.000Z", noteAt: "2026-10-23T12:30:00.000Z" },
  { choice: "until off", until: null, noteAt: "2026-10-23T11:30:00.000Z" },
])("rollback preserves an explicit $choice duration through an explanation edit", ({ until, noteAt }) => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  expect(turbo.autonomyEpisode?.boundUntil).toBe(EPISODE_UNTIL);
  expect(readTurboSettings(TURBO_PROJECT).turbo?.credits).toMatchObject({ approved: true, approvedAt: TURBO_START, accounts: ["acct-a"] });
  const stoppedAt = "2026-10-23T11:15:00.000Z";
  const why = "Keep the queue moving.";
  // An until-off choice withdraws paid authority; a finite Turbo duration
  // keeps the separately capped approval.
  const credits = until === null
    ? { ...turbo.credits, approved: false, until: FIXED_UNTIL, withdrawnAt: noteAt, withdrawnBy: OPERATOR, withdrawnWhy: "Until off withdraws paid authority." }
    : { ...turbo.credits, until: FIXED_UNTIL };
  commitRollbackRow({ ...raw, autonomy: { ...raw.autonomy!, enabled: false, endedAt: stoppedAt,
    endReason: "turned-off", updatedAt: stoppedAt },
    turbo: { ...turbo, until, updatedAt: noteAt, why, credits } });

  setSystemTime(new Date(noteAt));
  const saved = changeSeatTickSettings(TURBO_PROJECT, { monitorPrompt: "Check the queue." }, { at: noteAt, actor: OPERATOR }, file);
  expect(saved).toMatchObject({ ok: true, settings: { turbo: { enabled: true, startedAt: TURBO_START, until, why } } });
  resetLegacyDocumentStoresForTests();
  const current = readTurboSettings(TURBO_PROJECT, file).turbo!;
  expect(turboEpisodeKey(current)).toBe(`turbo:${TURBO_START}`);
  expect(current.autonomyEpisode).toBeUndefined();
  expect(current.switches).toEqual(turbo.switches);
  const paidApprovalStillValid = until !== null && Date.parse(noteAt) < Date.parse(FIXED_UNTIL);
  expect(current.credits).toMatchObject({ approved: paidApprovalStillValid, until: FIXED_UNTIL, accounts: ["acct-a"] });
  expect(turboCreditExempt(current, "acct-a", Date.now())).toBe(paidApprovalStillValid);
  expect(turboCreditExempt(current, "acct-b", Date.now())).toBe(false);

  const later = effectiveSeatTickSettings(readSeatTickSettings(TURBO_PROJECT, file), Date.parse(FIXED_UNTIL), 3_600_000).turbo;
  expect(later?.enabled).toBe(until === null);
  expect(turboCreditExempt(later, "acct-a", Date.parse(FIXED_UNTIL))).toBe(false);
});

test("an explanation-only rollback edit preserves a capped approval until its original cutoff", () => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  writeSeatTickSettings(TURBO_PROJECT, { ...raw, turbo: { ...turbo, credits: { ...turbo.credits, until: FIXED_UNTIL } } }, file);
  const wire = (readStateCollectionRows(db(), "seat_tick_settings") as { key: string; value: SeatTickSettings & {
    turbo?: TurboSetting & { credits: TurboCredits & { rollbackTurboUntil?: string | null } } } }[])
    .find(row => row.key === `p:${TURBO_PROJECT}`)!.value;
  expect(wire.turbo).toMatchObject({ until: FIXED_UNTIL, credits: { approved: true, rollbackTurboUntil: EPISODE_UNTIL } });
  const noteAt = "2026-10-23T10:45:00.000Z";
  commitRollbackRow({ ...wire, turbo: { ...wire.turbo!, updatedAt: noteAt, why: "Keep the queue moving." } });

  setSystemTime(new Date("2026-10-23T11:00:00.000Z"));
  const current = readTurboSettings(TURBO_PROJECT).turbo!;
  expect(current).toMatchObject({ startedAt: TURBO_START, until: EPISODE_UNTIL, why: "Keep the queue moving.",
    credits: { approved: true, approvedAt: TURBO_START, until: FIXED_UNTIL, accounts: ["acct-a"] },
  });
  expect(turboCreditExempt(current, "acct-a", Date.now())).toBe(true);
  expect(turboCreditExempt(current, "acct-b", Date.now())).toBe(false);

  setSystemTime(new Date(FIXED_UNTIL));
  const expired = readTurboSettings(TURBO_PROJECT).turbo!;
  expect(expired).toMatchObject({ enabled: true, until: EPISODE_UNTIL });
  expect(expired.credits).toMatchObject({ approved: true, until: FIXED_UNTIL });
  expect(turboCreditExempt(expired, "acct-a", Date.now())).toBe(false);
});

test.each(["a9d5ad59", "49ab4e03"])("rollback writer %s preserves the capped grant and honors a parent stop", writer => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  expect(turbo.credits.approved).toBe(true);
  const stoppedAt = "2026-10-23T11:00:00.000Z";
  const stopped = { ...raw.autonomy!, enabled: false, endedAt: stoppedAt, endReason: "turned-off" as const, updatedAt: stoppedAt };
  const rollbackRow = writer === "a9d5ad59" ? { ...raw, autonomy: stopped,
    turbo: { ...turbo, updatedAt: "2026-10-23T10:45:00.000Z", why: "Keep the queue moving." } } : { ...raw, autonomy: stopped };
  commitRollbackRow(rollbackRow);

  setSystemTime(new Date("2026-10-23T11:01:00.000Z"));
  type StoredRow = { key: string; value: SeatTickSettings & { turbo?: TurboSetting & { credits: TurboCredits & { rollbackTurboUntil?: string | null } } } };
  const stored = (readStateCollectionRows(db(), "seat_tick_settings") as StoredRow[])
    .find(row => row.key === `p:${TURBO_PROJECT}`)!.value;
  // The real approved flag remains visible so either rollback writer can
  // durably withdraw it through its ordinary endCredits path.
  expect(stored.turbo?.until).toBe(EPISODE_UNTIL);
  expect(stored.turbo?.credits.approved).toBe(true);
  expect(turboCreditExempt(stored.turbo, "acct-a", Date.now())).toBe(false);
  expect(readTurboSettings(TURBO_PROJECT).turbo).toMatchObject({ enabled: false, endedAt: stoppedAt,
    credits: { approved: false, accounts: ["acct-a"] }, switches: turbo.switches });
});

test.each(["a9d5ad59", "49ab4e03"])("rollback writer %s durably revokes an explicit withdrawal and an unapproved extension", writer => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  const capped = { ...turbo, credits: { ...turbo.credits, until: FIXED_UNTIL } };
  writeSeatTickSettings(TURBO_PROJECT, { ...raw, turbo: capped }, file);
  const wire = (readStateCollectionRows(db(), "seat_tick_settings") as { key: string; value: SeatTickSettings & {
    turbo?: TurboSetting & { credits: TurboCredits & { rollbackTurboUntil?: string | null } } } }[])
    .find(row => row.key === `p:${TURBO_PROJECT}`)!.value;
  expect(wire.turbo).toMatchObject({ until: FIXED_UNTIL, credits: { approved: true, rollbackTurboUntil: EPISODE_UNTIL } });
  const withdrawnAt = "2026-10-23T10:45:00.000Z";
  const withdrawalWrite = changeTurbo(wire.turbo, { credits: false, why: "Withdraw paid spend." },
    { at: withdrawnAt, actor: OPERATOR }, TURBO_PROJECT)!;
  const withdrawn = { ...wire, turbo: withdrawalWrite };
  commitRollbackRow(withdrawn);
  setSystemTime(new Date("2026-10-23T11:00:00.000Z"));
  const afterWithdrawal = readTurboSettings(TURBO_PROJECT).turbo!;
  expect(afterWithdrawal).toMatchObject({ until: EPISODE_UNTIL, credits: { approved: false, withdrawnAt } });
  expect(turboCreditExempt(afterWithdrawal, "acct-a", Date.now())).toBe(false);

  const extendedAt = "2026-10-23T11:00:00.000Z";
  const extensionWrite = changeTurbo(wire.turbo, { hours: 4, why: "Extended without paid-credit approval." },
    { at: extendedAt, actor: OPERATOR }, TURBO_PROJECT)!;
  const extended = { ...wire, turbo: extensionWrite };
  commitRollbackRow(extended);
  const afterExtension = readTurboSettings(TURBO_PROJECT).turbo!;
  expect(afterExtension).toMatchObject({ until: "2026-10-23T15:00:00.000Z", credits: { approved: false, until: FIXED_UNTIL } });
  expect(turboCreditExempt(afterExtension, "acct-a", Date.now())).toBe(false);
});

test("an explicit paid-approval withdrawal remains effective after rollback edits", () => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  const withdrawnAt = "2026-10-23T10:45:00.000Z";
  commitRollbackRow({ ...raw, turbo: { ...turbo, updatedAt: withdrawnAt, why: "Stop paid spend.",
    credits: { ...turbo.credits, approved: false, withdrawnAt, withdrawnBy: OPERATOR, withdrawnWhy: "Stop paid spend." } } });
  setSystemTime(new Date("2026-10-23T11:00:00.000Z"));
  expect(turboCreditExempt(readTurboSettings(TURBO_PROJECT).turbo, "acct-a", Date.now())).toBe(false);
});

test("a seat duration edit after the parent stop cannot detach Turbo or restore paid spend", () => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  const stoppedAt = "2026-10-23T11:15:00.000Z";
  const noteAt = "2026-10-23T13:30:00.000Z";
  const stopped = { ...raw.autonomy!, enabled: false, endedAt: stoppedAt, endReason: "turned-off" as const, updatedAt: stoppedAt };
  const manager = { kind: "manager" as const, project: TURBO_PROJECT, conversationId: "seat_fixture" };
  const rollbackRow = { ...raw, autonomy: stopped, turbo: { ...turbo, until: "2026-10-23T17:00:00.000Z",
    updatedAt: noteAt, setBy: manager, why: "Seat duration edit followed the stop." } };
  commitRollbackRow(rollbackRow);
  setSystemTime(new Date(noteAt));
  changeSeatTickSettings(TURBO_PROJECT, { monitorPrompt: "Check the queue." }, { at: noteAt, actor: OPERATOR }, file);
  const current = readTurboSettings(TURBO_PROJECT).turbo!;
  expect(current).toMatchObject({ enabled: false, endedAt: stoppedAt, credits: { approved: false, accounts: ["acct-a"] }, switches: turbo.switches });
  expect(current.autonomyEpisode).toBeDefined();
  expect(turboCreditExempt(current, "acct-a", Date.now())).toBe(false);
  expect(updateTurboEpisode(TURBO_PROJECT, TURBO_START, episode => ({ ...episode, revertedAt: noteAt }))?.revertedAt).toBe(noteAt);
});

test("a legacy seat shortening keeps the episode link and ends with its parent", () => {
  const raw = seedLinkedTurbo("2026-10-23T09:59:00.000Z");
  setSystemTime(new Date(TURBO_EDIT));
  const manager = { kind: "manager" as const, project: TURBO_PROJECT, conversationId: "seat_fixture" };
  const shortened = changeSeatTickSettings(TURBO_PROJECT, { turbo: { hours: 1, why: "Keep within the episode." } },
    { at: TURBO_EDIT, actor: manager }, file);
  expect(shortened).toMatchObject({ ok: true, settings: { turbo: { until: "2026-10-23T12:00:00.000Z",
    autonomyEpisode: { startedAt: "2026-10-23T09:59:00.000Z", boundUntil: "2026-10-23T12:00:00.000Z" } } } });
  const stoppedAt = "2026-10-23T11:15:00.000Z";
  const stopped = changeSeatTickSettings(TURBO_PROJECT, { autonomy: { enabled: false } }, { at: stoppedAt, actor: OPERATOR }, file);
  expect(stopped).toMatchObject({ ok: true, settings: { turbo: { enabled: false, endedAt: stoppedAt } } });
  expect(turboCreditExempt(readTurboSettings(TURBO_PROJECT).turbo, "acct-a", Date.parse(stoppedAt))).toBe(false);
});

test("a pre-snapshot deadline remains linked until an explicit operator duration", () => {
  const parentStart = "2026-10-23T09:59:00.000Z";
  const raw = seedLinkedTurbo(parentStart);
  const turbo = raw.turbo!;
  // The older row records a different deadline without recording why it changed.
  commitRollbackRow({ ...raw, turbo: { ...turbo, until: FIXED_UNTIL, updatedAt: TURBO_EDIT,
    autonomyEpisode: { project: TURBO_PROJECT, startedAt: parentStart } } });

  expect(readTurboSettings(TURBO_PROJECT, file).turbo).toMatchObject({ enabled: true, until: FIXED_UNTIL,
    autonomyEpisode: { project: TURBO_PROJECT, startedAt: parentStart } });
  const stop = { autonomy: { enabled: false } };
  const context = { at: TURBO_EDIT, actor: OPERATOR };
  const detached = changeSeatTickSettings(TURBO_PROJECT, { ...stop, turbo: { hours: 2 } }, context, file);
  expect(detached).toMatchObject({ ok: true, settings: { autonomy: { enabled: false },
    turbo: { enabled: true, startedAt: TURBO_START, until: "2026-10-23T13:00:00.000Z" } } });
  expect(readTurboSettings(TURBO_PROJECT, file).turbo?.autonomyEpisode).toBeUndefined();
});

test.each([
  { stopAt: "11:15", noteAt: "11:30", until: "12:00" },
  { stopAt: "10:45", noteAt: "11:30", until: "12:00" },
  { stopAt: "11:00", noteAt: "11:30", until: "12:00" },
  { stopAt: "11:15", noteAt: "12:30", until: "13:00" },
])("rollback keeps the fixed duration set at 11:00 with a $stopAt parent stop and $noteAt explanation edit", ({ stopAt, noteAt, until }) => {
  const raw = seedLinkedTurbo();
  const stoppedAt = `2026-10-23T${stopAt}:00.000Z`;
  const fixedUntil = `2026-10-23T${until}:00.000Z`;
  const notedAt = `2026-10-23T${noteAt}:00.000Z`;
  const stopped = { ...raw.autonomy!, enabled: false, endedAt: stoppedAt, endReason: "turned-off" as const, updatedAt: stoppedAt };
  commitRollbackRow({ ...raw, autonomy: stopped,
    turbo: { ...raw.turbo!, until: fixedUntil, updatedAt: notedAt, why: "Keep the queue moving." } });
  setSystemTime(new Date(notedAt));
  const saved = changeSeatTickSettings(TURBO_PROJECT, { monitorPrompt: "Check the queue." }, { at: notedAt, actor: OPERATOR }, file);
  expect(saved).toMatchObject({ ok: true, settings: { turbo: { enabled: true, startedAt: TURBO_START } } });
  const current = readTurboSettings(TURBO_PROJECT, file).turbo;
  expect(current).toMatchObject({ until: fixedUntil, why: "Keep the queue moving." });
  expect(current?.autonomyEpisode).toBeUndefined();
  expect(turboCreditExempt(current, "acct-a", Date.now())).toBe(true);
  setSystemTime(new Date(fixedUntil));
  expect(effectiveSeatTickSettings(readSeatTickSettings(TURBO_PROJECT), Date.now(), 3_600_000).turbo?.enabled).toBe(false);
  expect(turboCreditExempt(readTurboSettings(TURBO_PROJECT).turbo, "acct-a", Date.now())).toBe(false);
  expect(() => authorizeTurboTier(TURBO_PROJECT, `turbo:${TURBO_START}`, "conversation_fixture")).toThrow("Turbo episode ended");
});

test("a rollback autonomy edit can narrow but cannot extend the persisted Turbo grant", () => {
  const raw = seedLinkedTurbo();
  const autonomy = raw.autonomy!;
  commitRollbackRow({ ...raw, autonomy: { ...autonomy, until: "2026-10-23T20:00:00.000Z", updatedAt: TURBO_EDIT } });
  const note = changeSeatTickSettings(TURBO_PROJECT, { monitorPrompt: "Check the queue." }, { at: TURBO_EDIT, actor: OPERATOR }, file);
  expect(note).toMatchObject({ ok: true, settings: { turbo: { until: EPISODE_UNTIL } } });

  commitRollbackRow({ ...raw, autonomy: { ...autonomy, until: FIXED_UNTIL, updatedAt: TURBO_EDIT } });
  const narrowed = readTurboSettings(TURBO_PROJECT).turbo;
  expect(narrowed).toMatchObject({ enabled: true, until: FIXED_UNTIL, autonomyEpisode: { startedAt: TURBO_START } });
  expect(readTurboSettings(TURBO_PROJECT, file, Date.parse(FIXED_UNTIL)).turbo).toMatchObject({ enabled: false, endReason: "expired" });
});

test.each([TURBO_EDIT, TURBO_START])("a rollback Turbo note keeps its pre-snapshot link at a four-hour gap after the parent extends at %s", extendedAt => {
  const raw = seedLinkedTurbo();
  const turbo = raw.turbo!;
  const notedAt = "2026-10-23T14:00:00.000Z";
  commitRollbackRow({ ...raw,
    autonomy: { ...raw.autonomy!, until: "2026-10-23T20:00:00.000Z", updatedAt: extendedAt },
    turbo: { ...turbo, updatedAt: notedAt, why: "Keep the queue moving.", autonomyEpisode: { project: TURBO_PROJECT, startedAt: TURBO_START } },
  });
  setSystemTime(new Date(notedAt));
  expect(turboCreditExempt(readTurboSettings(TURBO_PROJECT).turbo, "acct-a", Date.now())).toBe(true);
  const saved = changeSeatTickSettings(TURBO_PROJECT, { monitorPrompt: "Check the queue." }, { at: notedAt, actor: OPERATOR }, file);
  expect(saved).toMatchObject({ ok: true, settings: { turbo: { until: EPISODE_UNTIL, autonomyEpisode: { startedAt: TURBO_START } } } });
  const stoppedAt = "2026-10-23T15:00:00.000Z";
  setSystemTime(new Date(stoppedAt));
  const stopped = changeSeatTickSettings(TURBO_PROJECT, { autonomy: { enabled: false } }, { at: stoppedAt, actor: OPERATOR }, file);
  expect(stopped).toMatchObject({ ok: true, settings: { turbo: { enabled: false, startedAt: TURBO_START, endedAt: stoppedAt } } });

  setSystemTime(new Date("2026-10-23T15:01:00.000Z"));
  const current = readTurboSettings(TURBO_PROJECT).turbo;
  expect(current).toMatchObject({ enabled: false, startedAt: TURBO_START, credits: { approved: false } });
  expect(turboCreditExempt(current, "acct-a", Date.now())).toBe(false);
  expect(() => authorizeTurboTier(TURBO_PROJECT, `turbo:${TURBO_START}`, "conversation_fixture")).toThrow("Turbo episode ended");
  expect(updateTurboEpisode(TURBO_PROJECT, TURBO_START, episode => {
    expect(episode.switches).toMatchObject([{ state: "switched", from: "default" }]);
    return { ...episode, revertedAt: new Date().toISOString() };
  })?.revertedAt).toBe("2026-10-23T15:01:00.000Z");
});
