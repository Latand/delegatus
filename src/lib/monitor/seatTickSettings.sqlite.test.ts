import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";

import { recordRevision } from "@/lib/mcp/listAnswers";
import { resetLegacyDocumentStoresForTests } from "@/lib/state/legacyDocumentStore";
import { SqliteStateCollection, readStateCollectionRevision, readStateCollectionRows, readStateImport } from "@/lib/state/sqliteStateStore";

import {
  changeSeatTickSettings,
  checkpointSeatTickSettingsRollbackMirrorForDemotion,
  defaultSeatTickSettings,
  effectiveSeatTickSettings,
  importLegacySeatTickSettings,
  readSeatTickCurationSetting,
  readSeatTickSettings,
  readSeatTickSettingsFile,
  readTurboSettings,
  updateTurboEpisode,
  writeSeatTickSettings,
  type SeatTickSettings,
  type SeatTickSettingsActor,
} from "./seatTickSettings";
import { turboActive, turboCreditExempt, turboMandate } from "./turbo";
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
  const row = { ...defaultSeatTickSettings(project), autoRotate: { enabled: true, thresholdPercent: 60, maxAgeHours: 12, updatedAt: "2026-10-09T03:00:00.000Z",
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
const SEAT: SeatTickSettingsActor = { kind: "manager", project: TURBO_PROJECT, conversationId: "seat_fixture", seatEpoch: 1 };

function readStoredTurboRow(): SeatTickSettings {
  const rows = readStateCollectionRows(db(), "seat_tick_settings") as { key: string; value: SeatTickSettings }[];
  return rows.find(row => row.key === `p:${TURBO_PROJECT}`)!.value;
}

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
  return readStoredTurboRow();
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
  const effective = effectiveSeatTickSettings(readSeatTickSettings(TURBO_PROJECT), Date.now(), 3_600_000);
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

  expect(turboActive(raw.turbo, Date.now())).toBe(false);
  expect(turboCreditExempt(raw.turbo, "acct-a", Date.now())).toBe(false);
  expect(effectiveSeatTickSettings({ ...readSeatTickSettings(TURBO_PROJECT), project: successor }, Date.now(), 3_600_000).turbo).toBeNull();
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

test("SQLite and the rollback mirror expose linked Turbo and paid approval as off", () => {
  const raw = seedLinkedTurbo();
  checkpointSeatTickSettingsRollbackMirrorForDemotion();
  const mirror = JSON.parse(fs.readFileSync(file, "utf8")) as { projects: Record<string, SeatTickSettings> };

  for (const row of [raw, mirror.projects[TURBO_PROJECT]!]) {
    // Both rollback revisions gate Turbo and paid credits on these stored flags.
    expect(row.turbo).toMatchObject({
      enabled: false, startedAt: TURBO_START, until: EPISODE_UNTIL, credits: { approved: false },
      switches: [{ state: "switched", from: "default" }],
    });
    expect(turboActive(row.turbo, Date.now())).toBe(false);
    expect(turboCreditExempt(row.turbo, "acct-a", Date.now())).toBe(false);
  }

  const current = readTurboSettings(TURBO_PROJECT).turbo;
  expect(turboActive(current, Date.now())).toBe(true);
  expect(turboCreditExempt(current, "acct-a", Date.now())).toBe(true);
});

test("a Turbo stop written by a rollback release leaves the linked grant off on return", () => {
  const raw = seedLinkedTurbo();
  // An older changeTurbo stamps endedAt even when the stored enabled flag is false.
  commitRollbackRow({ ...raw, turbo: { ...raw.turbo!, endedAt: TURBO_EDIT,
    endReason: "turned-off", updatedAt: TURBO_EDIT, setBy: SEAT, why: "Finish the acceleration." } });

  const current = readTurboSettings(TURBO_PROJECT).turbo;
  expect(current).toMatchObject({ enabled: false, endedAt: TURBO_EDIT,
    credits: { approved: false }, switches: [{ state: "switched" }] });
  expect(turboCreditExempt(current, "acct-a", Date.now())).toBe(false);
});

test("a legacy seat shortening keeps the episode link and ends with its parent", () => {
  const raw = seedLinkedTurbo();
  const turbo = readTurboSettings(TURBO_PROJECT).turbo!;
  const link = { project: TURBO_PROJECT, startedAt: TURBO_START };
  commitRollbackRow({ ...raw, turbo: { ...turbo, autonomyEpisode: link } });

  const shortened = changeSeatTickSettings(TURBO_PROJECT, { turbo: { hours: 1, why: "Keep within the episode." } },
    { at: TURBO_EDIT, actor: SEAT }, file);
  expect(shortened).toMatchObject({ ok: true, settings: { turbo: { until: FIXED_UNTIL, autonomyEpisode: link } } });
  expect(readTurboSettings(TURBO_PROJECT).turbo?.autonomyEpisode).toEqual(link);
  const stoppedAt = "2026-10-23T11:15:00.000Z";
  setSystemTime(new Date(stoppedAt));
  const stopped = changeSeatTickSettings(TURBO_PROJECT, { autonomy: { enabled: false } }, { at: stoppedAt, actor: OPERATOR }, file);
  expect(stopped).toMatchObject({ ok: true, settings: { turbo: { enabled: false, endedAt: stoppedAt } } });
  expect(turboCreditExempt(readTurboSettings(TURBO_PROJECT).turbo, "acct-a", Date.now())).toBe(false);
});

test("a pre-snapshot deadline remains linked until an explicit operator duration", () => {
  const parentStart = "2026-10-23T09:59:00.000Z";
  const raw = seedLinkedTurbo(parentStart);
  const turbo = readTurboSettings(TURBO_PROJECT).turbo!;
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

test("single-project edits avoid collection snapshots and identical writes preserve the revision", () => {
  seedLegacy();
  importLegacySeatTickSettings(file);
  const original = readSeatTickSettings("repo-alpha", file);
  const next = { ...original, monitorPrompt: "Review the release" };
  const snapshots = spyOn(SqliteStateCollection.prototype, "snapshot");
  try {
    writeSeatTickSettings("repo-alpha", next, file);
    const revision = readStateCollectionRevision(db(), "seat_tick_settings");
    writeSeatTickSettings("repo-alpha", next, file);
    expect(readStateCollectionRevision(db(), "seat_tick_settings")).toBe(revision);
    expect(snapshots).not.toHaveBeenCalled();
  } finally { snapshots.mockRestore(); }
  resetLegacyDocumentStoresForTests();
  expect(readSeatTickSettings("repo-alpha", file).monitorPrompt).toBe(next.monitorPrompt);
  expect(() => changeSeatTickSettings("repo-alpha", { enabled: true },
    { at: "2026-10-01T10:00:00.000Z", actor: OPERATOR }, file, () => { throw new Error("rollback"); })).toThrow("rollback");
  expect(readSeatTickSettings("repo-alpha", file).enabled).toBe(false);
});

test("curation reuses the last project until a raw commit, returning independent settings", () => {
  writeSeatTickSettings(QUIET.project, QUIET);
  const read = () => readSeatTickCurationSetting(QUIET.project);
  const held = read();
  held.enabled = false;
  const original = SqliteStateCollection.prototype.get;
  const get = spyOn(SqliteStateCollection.prototype, "get");
  const peer = new Database(db());
  try {
    expect(read()).toEqual({ enabled: true, intervalHours: 6, intervalMs: 21_600_000 });
    expect(get).not.toHaveBeenCalled();
    peer.query(`UPDATE state_rows SET value_json = json_set(value_json, '$.value.curation', json(?))
      WHERE collection = 'seat_tick_settings' AND row_key = ?`)
      .run(JSON.stringify({ enabled: false, intervalHours: 2 }), `p:${QUIET.project}`);
    expect(read()).toEqual({ enabled: false, intervalHours: 2, intervalMs: 7_200_000 });
    expect(readSeatTickCurationSetting("other").enabled).toBe(true);
    get.mockImplementationOnce(function (this: SqliteStateCollection<unknown>, key) {
      const row = original.call(this, key);
      peer.query("UPDATE state_rows SET value_json = json_remove(value_json, '$.value.curation') WHERE collection = 'seat_tick_settings' AND row_key = ?").run(key);
      return row;
    });
    expect(read().enabled).toBe(false);
    expect(read().enabled).toBe(true);
  } finally { get.mockRestore(); peer.close(); }
});
