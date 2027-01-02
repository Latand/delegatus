import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* One project's rows over the machine's, against the real store in a state
   directory of this file's own. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-project-rows-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;
afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { changeProjectRoleMapping, changeRoleMapping, loadRoleDefinitions, loadRoleRegistrySnapshot, loadRoleRegistrySnapshotOrDefaults, roleMappingRow } = await import("./store");
const { projectRoleRows } = await import("./projectRows");
const { resolveSpawnRole } = await import("./registry");
const { ENGINE_MODELS } = await import("@/lib/agent/models");
const { persistProjectAliases } = await import("@/lib/projects/aliases");

const file = path.join(sandbox, "role-project-rows.json");
const audit = path.join(sandbox, "role-presets-audit.jsonl");
const NOW = Date.parse("2026-12-24T09:00:00.000Z");
const SOL = { engine: "codex" as const, model: "gpt-6.1-sol", effort: "high" };
const OPUS = { engine: "claude" as const, model: "opus", effort: "high" };
const SEAT = { actor: { kind: "manager", conversationId: "seat-1", role: "orchestrator" }, clientRequestId: "order-1" };
const row = (project: string, key: string) => roleMappingRow(loadRoleDefinitions(project), key);
const auditLines = () => fs.readFileSync(audit, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { project?: string; actor: unknown; rows: { row: string; before: unknown; after: unknown; until?: string | null; cleared?: true }[] });

let machine: ReturnType<typeof row>;
beforeEach(() => {
  for (const name of [file, audit]) fs.rmSync(name, { force: true });
  changeRoleMapping({ builder: { config: null, variants: { frontend: null } } }, {});
  fs.rmSync(audit, { force: true });
  machine = row("", "builder");
});

test("a project's row stands over the machine's for that project alone, and clearing it gives the machine's back", () => {
  const written = changeProjectRoleMapping("atlas", { builder: { config: SOL, variants: { frontend: SOL } } }, { writer: SEAT, now: NOW });
  expect(written).toMatchObject({ state: "written", rows: [{ row: "builder", before: machine, after: SOL, until: null }, { row: "builder:frontend", after: SOL }] });
  expect(row("atlas", "builder")).toMatchObject(SOL);
  expect(row("atlas", "builder:frontend")).toMatchObject(SOL);
  expect(row("", "builder")).toEqual(machine);
  expect(row("borealis", "builder")).toEqual(machine);
  expect(resolveSpawnRole({ role: "builder", project: "atlas" })).toMatchObject({ ok: true, value: { config: SOL } });
  expect(resolveSpawnRole({ role: "builder", project: "borealis" })).toMatchObject({ ok: true, value: { config: machine } });

  /* A later machine change does not move a row the project holds; the cleared row follows it. */
  changeRoleMapping({ builder: { config: OPUS } }, {});
  expect(row("atlas", "builder")).toMatchObject(SOL);
  const cleared = changeProjectRoleMapping("atlas", { builder: { config: null } }, { writer: SEAT });
  expect(cleared).toMatchObject({ state: "written", rows: [{ row: "builder", cleared: true, after: OPUS }] });
  expect(row("atlas", "builder")).toMatchObject(OPUS);
  expect(Object.keys(projectRoleRows("atlas"))).toEqual(["builder:frontend"]);
});

test("a row holds until its end and the machine's row holds from that moment", () => {
  const until = new Date(NOW + 60_000).toISOString();
  expect(changeProjectRoleMapping("atlas", { builder: { config: SOL } }, { until, now: NOW }).state).toBe("written");
  expect(projectRoleRows("atlas", NOW + 59_999).builder).toMatchObject({ ...SOL, until });
  expect(projectRoleRows("atlas", NOW + 60_000)).toEqual({});
  /* An end that has passed is refused and nothing is stored. */
  const before = fs.readFileSync(file, "utf8");
  expect(changeProjectRoleMapping("atlas", { builder: { config: OPUS } }, { until: new Date(NOW).toISOString(), now: NOW }).state).toBe("invalid");
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  /* The ended row leaves the file with the next write. */
  changeProjectRoleMapping("atlas", { reviewer: { config: OPUS } }, { now: NOW + 120_000 });
  expect(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).projects.atlas)).toEqual(["reviewer"]);
});

test("the revision names the project's rows: a stale one writes nothing, and a project without rows shares the machine's", () => {
  const machineRevision = loadRoleRegistrySnapshot().revision;
  expect(loadRoleRegistrySnapshot("atlas").revision).toBe(machineRevision);
  changeProjectRoleMapping("atlas", { builder: { config: SOL } }, { expectedRevision: machineRevision });
  const revision = loadRoleRegistrySnapshot("atlas").revision;
  expect(revision).not.toBe(machineRevision);
  expect(changeProjectRoleMapping("atlas", { builder: { config: OPUS } }, { expectedRevision: machineRevision })).toMatchObject({ state: "stale", current: { revision } });
  expect(row("atlas", "builder")).toMatchObject(SOL);
  /* A change of the machine's table moves it too: what the project reads is made of both. */
  changeRoleMapping({ verifier: { config: OPUS } }, {});
  expect(loadRoleRegistrySnapshot("atlas").revision).not.toBe(revision);
});

test("a move onto Antigravity needs its row confirmed, and clearing a row never does", () => {
  const agy = { engine: "antigravity" as const, model: ENGINE_MODELS.antigravity[0]!.id, effort: "high" };
  expect(changeProjectRoleMapping("atlas", { reviewer: { config: agy } }, {})).toMatchObject({ state: "antigravity_unconfirmed", rows: [{ row: "reviewer" }] });
  expect(fs.existsSync(file)).toBe(false);
  expect(changeProjectRoleMapping("atlas", { reviewer: { config: agy } }, { confirmedAntigravity: ["reviewer"] }).state).toBe("written");
  expect(changeProjectRoleMapping("atlas", { reviewer: { config: null } }, {}).state).toBe("written");
});

test("a project's row carries no memory cap and no prompt text, and keeps the machine row's cap", () => {
  expect(changeProjectRoleMapping("atlas", { builder: { config: { ...SOL, agentMemoryMaxBytes: 4 * 1024 ** 3 } } }, {}).state).toBe("invalid");
  expect(changeProjectRoleMapping("atlas", { builder: { promptScaffold: null } }, {}).state).toBe("invalid");
  expect(fs.existsSync(file)).toBe(false);
  changeRoleMapping({ builder: { config: { ...OPUS, agentMemoryMaxBytes: 8 * 1024 ** 3 } } }, {});
  changeProjectRoleMapping("atlas", { builder: { config: SOL } }, {});
  expect(row("atlas", "builder")).toEqual({ ...SOL, agentMemoryMaxBytes: 8 * 1024 ** 3 });
});

test("every write is recorded with its project and author, and a repeat of the same order records nothing", () => {
  changeProjectRoleMapping("atlas", { builder: { config: SOL } }, { writer: SEAT });
  expect(changeProjectRoleMapping("atlas", { builder: { config: SOL } }, { writer: SEAT })).toMatchObject({ state: "written", rows: [] });
  expect(auditLines()).toMatchObject([{ project: "atlas", actor: SEAT.actor, rows: [{ row: "builder", before: machine, after: SOL }] }]);
  /* A write whose record cannot be stored is not made. */
  fs.rmSync(audit); fs.mkdirSync(audit);
  const stored = fs.readFileSync(file, "utf8");
  try {
    expect(() => changeProjectRoleMapping("atlas", { builder: { config: OPUS } }, { writer: SEAT })).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(stored);
  } finally { fs.rmSync(audit, { recursive: true, force: true }); }
});

test("a file this release cannot read refuses a write and is left as it stands; a read says so and falls back", () => {
  fs.writeFileSync(file, "{ not json");
  expect(() => changeProjectRoleMapping("atlas", { builder: { config: SOL } }, {})).toThrow();
  expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
  expect(() => loadRoleDefinitions("atlas")).toThrow();
  expect(loadRoleRegistrySnapshotOrDefaults("atlas").health.state).not.toBe("healthy");
  /* The machine's own table does not depend on it. */
  expect(row("", "builder")).toEqual(machine);
});

test("a held row this release cannot run is cleared or replaced by the ordinary write", () => {
  for (const [config, expected] of [[null, machine], [SOL, SOL]] as const) {
    changeProjectRoleMapping("atlas", { builder: { config: OPUS } }, {});
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    stored.projects.atlas.builder.effort = "a-later-effort";
    fs.writeFileSync(file, `${JSON.stringify(stored)}\n`);
    expect(() => loadRoleDefinitions("atlas")).toThrow();
    /* Another row's write still says what is wrong instead of dropping it. */
    expect(() => changeProjectRoleMapping("atlas", { reviewer: { config: OPUS } }, {})).toThrow("invalid role override: builder");
    expect(changeProjectRoleMapping("atlas", { builder: { config } }, {}).state).toBe("written");
    expect(row("atlas", "builder")).toMatchObject(expected!);
  }
});

test("the rows follow a project whose key moved", () => {
  changeProjectRoleMapping("old-key", { builder: { config: SOL } }, {});
  expect(persistProjectAliases([{ source: "old-key", target: "new-key", displayName: "Moved fixture" }])).toBe(true);
  expect(row("new-key", "builder")).toMatchObject(SOL);
  expect(row("old-key", "builder")).toMatchObject(SOL);
  changeProjectRoleMapping("new-key", { builder: { config: null } }, {});
  expect(row("new-key", "builder")).toEqual(machine);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).projects).toEqual({});
});

test("a project's row in persistent mode survives the file and reads as an ordinary effort to a release without the mode", () => {
  const PERSISTENT = { engine: "codex" as const, model: "gpt-6.3-astra", effort: "persistent" };
  changeProjectRoleMapping("atlas", { builder: { config: PERSISTENT }, reviewer: { config: SOL } }, { writer: SEAT, now: NOW });
  expect(row("atlas", "builder")).toMatchObject(PERSISTENT);
  expect(projectRoleRows("atlas", NOW).builder).not.toHaveProperty("persistent");
  const stored = JSON.parse(fs.readFileSync(file, "utf8")).projects.atlas;
  expect(stored).toMatchObject({ builder: { effort: "high", persistent: true }, reviewer: { effort: "high" } });
  expect(stored.reviewer).not.toHaveProperty("persistent");
  changeProjectRoleMapping("atlas", { reviewer: { config: null } }, { writer: SEAT, now: NOW });
  expect(row("atlas", "builder")).toMatchObject(PERSISTENT);
  expect(row("", "builder")).toEqual(machine);
});
