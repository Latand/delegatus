import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import type { RoleMemoryRule } from "@/lib/memory/roleTypes";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { chooseSource } from "@/lib/memory/fixtures/source";
import { advanceMemorySource, engineMemoryOff, readMemorySourceFile, selectProjectMemorySource } from "@/lib/memory/source";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { GET, PUT } from "./route";
import * as importController from "@/lib/memory/importController";
import { readImportRecord } from "@/lib/memory/importStore";
import { roleMemoryCollection } from "@/lib/memory/roleStore";

const previous = process.env.LLV_STATE_DIR;
let root: string;
let registry: AgentRegistry;
let schedule: ReturnType<typeof spyOn>;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-source-route-")); process.env.LLV_STATE_DIR = root;
  registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  schedule = spyOn(importController, "scheduleProjectMemoryImport").mockResolvedValue(undefined);
});
afterEach(() => {
  schedule.mockRestore();
  setAgentRegistryForTests(null); registry.close();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
/** One active seat on the installation: the place the memory import runs. */
function seedSeat(project = "atlas") {
  const at = "2026-11-11T00:00:00.000Z";
  beginOrchestratorSeatIntent({ project, mandate: "Run work", clientRequestId: `seat-${project}`, mode: "existing", conversationId: `conversation_${project}`, now: at });
  completeOrchestratorSeatIntent({ project, clientRequestId: `seat-${project}`, conversationId: `conversation_${project}`, path: `${project}.jsonl`, now: at });
}
function request(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/memory/source", { method: "PUT", headers: { cookie: `llv_operator=${soloBrowserSession()}`, "Content-Type": "application/json", Origin: "http://localhost", host: "localhost", ...headers }, body: JSON.stringify(body) });
}
function get(project?: string) {
  const url = new URL("http://localhost/api/memory/source");
  if (project !== undefined) url.searchParams.set("project", project);
  return GET(new Request(url));
}

test("a switch, flip and manual undo affect one project and keep both stores", async () => {
  chooseSource("engines");
  seedSeat();
  seedSeat("boreal");
  const installation = fs.readFileSync(path.join(root, "memory-source.json"), "utf8");
  const other = await (await get("boreal")).json();
  const response = await get("atlas");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ project: "atlas", choice: "engines", orchestrator: true });
  const put = await PUT(request({ project: "atlas", source: "delegatus", phase: "active", roots: { claudeHomes: [root] } }));
  expect(put.status).toBe(200);
  expect(schedule).toHaveBeenCalledWith("atlas");
  const started = await put.json();
  expect(started).toMatchObject({ project: "atlas", choice: "delegatus", phase: "importing", trial: { previousChoice: "engines" } });
  const id = started.trial.id as string;
  const record = readImportRecord(id)!;
  expect(record.project).toBe("atlas");
  expect(record.roots).toBeUndefined();
  // The curator's lifecycle owns these two transitions.
  expect(await advanceMemorySource(id, "draining", "2026-12-10T12:00:00.000Z", undefined, "boreal")).toBe(false);
  expect(await advanceMemorySource(id, "draining", "2026-12-10T12:00:00.000Z", undefined, "atlas")).toBe(true);
  expect(await advanceMemorySource(id, "active", "2026-12-10T13:00:00.000Z", undefined, "atlas")).toBe(true);
  expect((await (await get("atlas")).json())).toMatchObject({ phase: "active", trial: { id, drainedAt: "2026-12-10T13:00:00.000Z" } });
  expect(engineMemoryOff({ project: "atlas" })).toBe(true);
  expect(engineMemoryOff({ project: "boreal" })).toBe(false);
  expect(await (await get("boreal")).json()).toEqual(other);

  fs.mkdirSync(record.backup, { recursive: true });
  const backup = path.join(record.backup, "manifest.json");
  fs.writeFileSync(backup, "fixture backup");
  const nativeStore = path.join(root, "native-memory.md");
  fs.writeFileSync(nativeStore, "fixture native note");
  const undo = { project: "atlas", undo: id };
  expect((await PUT(request({ ...undo, project: "boreal" }))).status).toBe(409);
  expect((await PUT(request(undo, { Origin: "https://other.example" }))).status).toBe(403);
  const receipt = registry.beginSpawn("codex", root, { cwd: root, title: "Synthetic memory settings caller" });
  const capability = registry.rotateSpawnCapabilityForReceipt(receipt.launchId);
  expect((await PUT(request(undo, { "x-llv-spawn-capability": capability }))).status).toBe(403);
  expect(engineMemoryOff({ project: "atlas" })).toBe(true);
  const reverted = await PUT(request(undo));
  expect(reverted.status).toBe(200);
  const restored = await reverted.json();
  // Read the time before matching: an asymmetric matcher inside toMatchObject
  // can be written back into the received object under Bun.
  const undoneAt: unknown = restored.trial?.undo?.at;
  expect(typeof undoneAt).toBe("string");
  expect(Number.isFinite(Date.parse(undoneAt as string))).toBe(true);
  expect(restored).toMatchObject({ choice: "engines", trial: { id, undo: { at: undoneAt, by: "operator" } } });
  expect(await selectProjectMemorySource("atlas", id, () => false, "2026-12-17T13:00:00.000Z")).toBeNull();
  expect(await (await get("atlas")).json()).toEqual(restored);
  expect(engineMemoryOff({ project: "atlas" })).toBe(false);
  expect(await (await get("boreal")).json()).toEqual(other);
  expect(fs.readFileSync(path.join(root, "memory-source.json"), "utf8")).toBe(installation);
  expect(fs.readFileSync(backup, "utf8")).toBe("fixture backup");
  expect(fs.readFileSync(nativeStore, "utf8")).toBe("fixture native note");
  expect(readImportRecord(id)).toEqual(record);
});

test("an import requires its own project's seat and cannot start installation-wide", async () => {
  seedSeat("boreal");
  expect((await PUT(request({ source: "delegatus" }))).status).toBe(400);
  const refused = await PUT(request({ project: "atlas", source: "delegatus" }));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "no_orchestrator" });
  expect(readMemorySourceFile("atlas")).toBeNull();
  expect(fs.existsSync(path.join(root, "memory-source-projects"))).toBe(false);
  expect((await (await get("atlas")).json()).orchestrator).toBe(false);
  expect((await (await get("boreal")).json()).orchestrator).toBe(true);
  expect((await get("*")).status).toBe(400);
});

test("the legacy installation reversal restores engines with imported, learned and native stores intact", async () => {
  const { writeImportRows } = await import("@/lib/memory/importStore");
  chooseSource("active");
  const source = readMemorySourceFile()!;
  const backup = path.join(root, "backup", source.importId!);
  const record = { kind: "import", id: source.importId!, state: "ready", at: source.changedAt, previous: null, backup,
    files: 1, candidates: 1, parts: 1 } as const;
  await writeImportRows([record]);
  const rule: RoleMemoryRule = { kind: "rule", id: "r_000000000000001a", scope: "project:atlas", state: "active",
    rule: "Read the current project settings before launching its worker.", why: "The settings follow the project.",
    hints: [], createdAt: source.changedAt, changedAt: source.changedAt,
    source: { origin: "seat", project: "atlas", conversationId: "conversation_fixture", roleId: "orchestrator", fixRound: false } };
  roleMemoryCollection(true)!.boundedPatch(1, tx => tx.put({ ...rule, hints: [] }));
  fs.mkdirSync(backup, { recursive: true });
  const manifest = path.join(backup, "manifest.json"), native = path.join(root, "native-memory.md");
  fs.writeFileSync(manifest, "fixture manifest");
  fs.writeFileSync(native, "fixture native note");

  for (const project of ["atlas", "boreal"]) {
    const body = await (await get(project)).json();
    expect(body).toMatchObject({ project, choice: "delegatus", phase: "active" });
    expect(body.trial).toBeUndefined();
    expect(engineMemoryOff({ project })).toBe(true);
  }
  expect((await PUT(request({ source: "engines" }, { Origin: "https://other.example" }))).status).toBe(403);
  expect(readMemorySourceFile()).toEqual(source);
  const reversed = await PUT(request({ source: "engines" }));
  expect(reversed.status).toBe(200);
  expect(await reversed.json()).toMatchObject({ choice: "engines" });
  for (const project of ["atlas", "boreal"]) {
    expect(await (await get(project)).json()).toMatchObject({ project, choice: "engines" });
    expect(engineMemoryOff({ project })).toBe(false);
  }
  expect(fs.existsSync(path.join(root, "memory-source-projects"))).toBe(false);
  expect(schedule).not.toHaveBeenCalled();
  expect(readImportRecord(record.id)).toEqual(record);
  expect(roleMemoryCollection()?.get(`r:${rule.id}`)).toEqual(rule);
  expect(fs.readFileSync(manifest, "utf8")).toBe("fixture manifest");
  expect(fs.readFileSync(native, "utf8")).toBe("fixture native note");
});

test("the project switch starts its own import and leaves due sync and other trials for the scanner", async () => {
  const importJob = await import("@/lib/memory/importJob");
  const { runMemoryImportWork } = await import("@/lib/memory/importWork");
  const { advanceMemoryImportWork } = await import("@/lib/memory/importLifecycle");
  const { memorySyncDue } = await import("@/lib/memory/importSync");
  const { selectMemorySource } = await import("@/lib/memory/source");
  const at = "2026-10-22T00:00:00.000Z";
  const roots = { claudeHomes: [], codexHomes: [] };
  chooseSource("importing");
  const installationId = readMemorySourceFile()!.importId!;
  await runMemoryImportWork({ importId: installationId, previous: null, roots, at });
  expect(await selectMemorySource("engines", at)).toBeNull();
  const installation = readImportRecord(installationId);
  expect(memorySyncDue(installation, Date.parse(at))).toBe(true);
  expect(await selectProjectMemorySource("boreal", null, () => true, at)).toBeNull();
  const otherSource = readMemorySourceFile("boreal")!;
  const other = readImportRecord(otherSource.importId!);
  expect(other?.state).toBe("copying");
  seedSeat();

  schedule.mockRestore();
  const kickoff = spyOn(importController, "scheduleProjectMemoryImport");
  schedule = kickoff;
  // Keep the worker's input on the fixture stores and its clock fixed.
  const job = spyOn(importJob, "runMemoryImport").mockImplementation(input => input.advance
    ? advanceMemoryImportWork({ ...input, roots, at }, { legacy: async () => [] })
    : runMemoryImportWork({ ...input, roots, at }));
  setSystemTime(new Date(at));
  try {
    const response = await PUT(request({ project: "atlas", source: "delegatus" }));
    expect(response.status).toBe(200);
    const { trial } = await response.json();
    expect(kickoff).toHaveBeenCalledWith("atlas");
    await kickoff.mock.results[0]?.value;
    expect(job).toHaveBeenCalledTimes(1);
    expect(readImportRecord(trial.id)).toMatchObject({ state: "ready", project: "atlas" });
    expect(readImportRecord(installationId)).toEqual(installation);
    expect(readImportRecord(otherSource.importId!)).toEqual(other);
    expect(readMemorySourceFile("boreal")).toEqual(otherSource);
    await importController.scheduleMemoryImport(() => Date.parse(at));
    expect(readImportRecord(installationId)?.sync).toMatchObject({ result: "ok", lastAt: at });
    expect(readImportRecord(otherSource.importId!)).toMatchObject({ state: "ready", project: "boreal" });
  } finally { setSystemTime(); job.mockRestore(); }
});

test("an unreadable seat cannot authorize a project import", async () => {
  fs.writeFileSync(path.join(root, "orchestrator-seats.json"), "{");
  expect((await PUT(request({ project: "atlas", source: "delegatus" }))).status).toBe(409);
  expect((await (await get("atlas")).json()).orchestrator).toBe(false);
});

test("invalid bodies change nothing", async () => {
  for (const value of [null, [], {}, { source: "other" }, { project: "*", source: "delegatus" }, { project: "atlas", source: "engines" },
    { project: "atlas", source: "delegatus", syncIntervalHours: 0 }, { project: "atlas", source: "delegatus", undo: "old-import" }]) {
    expect((await PUT(request(value))).status).toBe(400);
  }
  expect((await PUT(new NextRequest("http://localhost/api/memory/source", { method: "PUT", headers: { cookie: `llv_operator=${soloBrowserSession()}`, Origin: "http://localhost", host: "localhost" }, body: "{" }))).status).toBe(400);
  expect(readMemorySourceFile()).toBeNull();
});

test("a durable undo failure leaves both choices intact", async () => {
  seedSeat();
  const started = await (await PUT(request({ project: "atlas", source: "delegatus" }))).json();
  const before = readMemorySourceFile("atlas");
  const rename = spyOn(fs, "renameSync").mockImplementation(() => { throw Error("fixture refused rename"); });
  try {
    const response = await PUT(request({ project: "atlas", undo: started.trial.id }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "write_failed" });
    expect(readMemorySourceFile("atlas")).toEqual(before);
    expect(readMemorySourceFile("boreal")).toBeNull();
  } finally { rename.mockRestore(); }
});

test("the operator sets the sync interval; other callers and invalid values change nothing", async () => {
  const file = path.join(root, "memory-sync.json");
  for (const value of [-1, 169, 1.5, "6", null]) expect((await PUT(request({ syncIntervalHours: value }))).status).toBe(400);
  expect((await PUT(request({ syncIntervalHours: 6 }, { Origin: "https://other.example" }))).status).toBe(403);
  expect(fs.existsSync(file)).toBe(false);
  const accepted = await PUT(request({ syncIntervalHours: 0 }));
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ choice: null, phase: null, orchestrator: false });
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ schemaVersion: 1, intervalHours: 0 });
  expect(readMemorySourceFile()).toBeNull();
});

test("projects inheriting engines read the installation sync schedule, off state and failure", async () => {
  chooseSource("draining");
  expect((await (await get()).json()).sync).toBeUndefined();
  const { importCollection } = await import("@/lib/memory/importStore");
  const record = { kind: "import", id: "fixture-import", state: "ready", at: "2026-10-17T00:00:00.000Z", previous: null, backup: path.join(root, "backups", "engine-memory", "fixture-import"), files: 1, candidates: 1, parts: 1,
    sync: { lastAt: "2026-10-22T00:00:00.000Z", result: "ok", added: 3 } } as const;
  const imports = importCollection(true)!;
  imports.boundedPatch(2, tx => tx.put(record));
  fs.writeFileSync(path.join(root, "memory-source.json"), JSON.stringify({ ...readMemorySourceFile(), source: "engines" }));
  const body = await (await get()).json();
  expect(body.sync).toEqual({ intervalHours: 24, lastAt: "2026-10-22T00:00:00.000Z", nextAt: expect.any(String), added: 3, capped: false, failure: null });
  const scoped = await (await get("atlas")).json();
  expect(scoped).toMatchObject({ project: "atlas", choice: "engines", sync: { ...body.sync, nextAt: expect.any(String) } });
  expect(JSON.stringify(scoped)).not.toContain(root);
  expect((await PUT(request({ syncIntervalHours: 0 }))).status).toBe(200);
  expect((await (await get("atlas")).json()).sync).toMatchObject({ intervalHours: 0, nextAt: null });
  expect((await PUT(request({ syncIntervalHours: 24 }))).status).toBe(200);
  imports.boundedPatch(2, tx => tx.put({ ...record, sync: { ...record.sync, result: "failed", reason: "interrupted" } }));
  expect((await (await get("atlas")).json()).sync).toMatchObject({ intervalHours: 24, failure: "interrupted" });
  seedSeat();
  const switching = await PUT(request({ project: "atlas", source: "delegatus" }));
  expect(switching.status).toBe(200);
  expect((await switching.json()).sync).toBeUndefined();
  expect((await (await get("boreal")).json()).sync).toMatchObject({ failure: "interrupted" });
});

test("an import that failed after the current choice is named on the read; a newer choice or Delegatus hides it", async () => {
  const { writeImportRows } = await import("@/lib/memory/importStore");
  const record = (id: string, at: string, state: "failed" | "ready", reason?: "integrity" | "interrupted") => ({ kind: "import" as const, id, state, at, previous: null,
    backup: path.join(root, "backups", "engine-memory", id), files: 0, candidates: 0, parts: 0, ...(reason ? { reason } : {}) });
  const read = async () => (await get()).json();
  /* No import store yet: the unchosen read is unchanged. */
  expect(await read()).toEqual({ choice: null, phase: null, orchestrator: false });
  await writeImportRows([record("fixture-old", "2026-10-17T10:00:00.000Z", "failed", "interrupted"), record("fixture-new", "2026-10-17T12:00:00.000Z", "failed", "integrity"), record("fixture-ok", "2026-10-17T13:00:00.000Z", "ready")]);
  expect(await read()).toEqual({ choice: null, phase: null, orchestrator: false, lastFailure: { reason: "integrity", at: "2026-10-17T12:00:00.000Z" } });
  /* The engines position restored by the failed import keeps its earlier changedAt. */
  fs.writeFileSync(path.join(root, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "engines", changedAt: "2026-10-17T11:00:00.000Z" }));
  expect((await read()).lastFailure).toEqual({ reason: "integrity", at: "2026-10-17T12:00:00.000Z" });
  /* A later choice: the successful import's engines position, which keeps its import id. */
  fs.writeFileSync(path.join(root, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "engines", changedAt: "2026-10-17T13:30:00.000Z", importId: "fixture-ok", phase: "active" }));
  expect((await read()).lastFailure).toBeUndefined();
  chooseSource("active");
  expect((await read()).lastFailure).toBeUndefined();
});

test("GET names the admission hold in front of the import's pending passes, by word and only while parts are pending", async () => {
  const { writeImportRows } = await import("@/lib/memory/importStore");
  const { defaultSeatTickSettings, writeSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const progress = (pendingParts: number) => ({ files: 351, parts: 351, pendingFiles: pendingParts, pendingParts, pendingLoadedParts: pendingParts, adopted: 80, dropped: 40 });
  const seed = (pendingParts: number) => writeImportRows([{ kind: "import", id: "fixture-import", state: "ready", at: "2026-10-17T00:00:00.000Z", previous: null,
    backup: path.join(root, "backups", "engine-memory", "fixture-import"), files: 351, candidates: 351, parts: 351, hostProject: "held-project", progress: progress(pendingParts) }]);
  const read = async () => (await get()).json();
  chooseSource("importing"); await seed(231);
  /* Nothing holds it: no word. */
  expect((await read()).import.admission).toBeUndefined();
  /* Seat wakes off for the host project. */
  writeSeatTickSettings("held-project", { ...defaultSeatTickSettings("held-project"), enabled: false });
  const held = await read();
  expect(held.import).toMatchObject({ admission: "wakesOff", counts: { pendingParts: 231 } });
  expect(JSON.stringify(held)).not.toContain("curation:");
  expect(JSON.stringify(held)).not.toContain(root);
  /* Nothing left to pass: the hold stops nothing, so it is not named. */
  await seed(0);
  expect((await read()).import.admission).toBeUndefined();
  /* The automatic update draining holds every project. */
  writeSeatTickSettings("held-project", defaultSeatTickSettings("held-project"));
  await seed(10);
  fs.mkdirSync(path.join(root, "self-update"), { recursive: true });
  fs.writeFileSync(path.join(root, "self-update", "auto-drain.json"), JSON.stringify({ id: "drain", target: "release", since: "2026-10-17T00:00:00.000Z", until: 0, persistent: true }));
  expect((await read()).import.admission).toBe("update");
  /* The engines position names no hold: the sync is not the import. */
  chooseSource("engines");
  expect((await read()).import?.admission).toBeUndefined();
});

test("the driver's frame states read back through GET with the hold or the undo they draw", async () => {
  const { MEMORY_SOURCE_FRAME_STATES, seedMemorySourceState } = await import("@/lib/memory/fixtures/sourceStates");
  const wanted: Partial<Record<typeof MEMORY_SOURCE_FRAME_STATES[number], { admission?: string; undo?: unknown }>> = {
    "importing-held": { admission: "wakesOff" }, "draining-held": { admission: "update" },
    "active-undone": { undo: { state: "undone", kept: 0 } }, "active-partly-undone": { undo: { state: "partlyUndone", kept: 1 } },
  };
  for (const state of MEMORY_SOURCE_FRAME_STATES) {
    await seedMemorySourceState(state);
    const body = await (await get()).json();
    expect({ state, admission: body.import?.admission, undo: body.import?.undo }).toEqual({ state, admission: wanted[state]?.admission, undo: wanted[state]?.undo });
  }
});
