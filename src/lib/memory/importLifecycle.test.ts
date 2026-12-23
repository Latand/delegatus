import { beforeEach, afterEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { runMemoryImportWork } from "./importWork";
let advanceMemoryImportWork: typeof import("./importLifecycle").advanceMemoryImportWork;
let legacyMemoryGenerations: typeof import("./importLifecycle").legacyMemoryGenerations;
let importTrialExcludes: typeof import("./importLifecycle").importTrialExcludes;
import { readImportCandidates, readImportRecord } from "./importStore";
import { selectImportBatch } from "./importCuration";
let candidateState: typeof import("./importCuration").candidateState;
import { engineMemoryOff, readMemorySourceFile, selectProjectMemorySource, setMemorySource } from "./source";
import { claimPass, patchPass } from "./curation/store";
import { readCuration } from "./curation/read";
import { applyCuration, revertCuratorPass } from "./curation/apply";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import type { RegistryFile } from "@/lib/agent/registry";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { joinMovedScopes, roleMemoryCollection, roleScope } from "./roleStore";
import type { ImportManifest, ImportRoots } from "./importTypes";

const AT = "2026-10-19T00:00:00.000Z", NOW = Date.parse(AT), PROJECT = "import-fixture", ID = "fixture-import";
const sha = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
let root: string, memory: string, roots: ImportRoots;
const previous = process.env.LLV_STATE_DIR;
const at = (delta: number) => new Date(NOW + delta).toISOString();
beforeEach(async () => {
  resetProjectAliasesForTests();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "import-lifecycle-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const home = path.join(root, "claude"); memory = path.join(home, "projects", "fixture", "memory");
  roots = { claudeHomes: [home], codexHomes: [] };
  await fs.mkdir(memory, { recursive: true }); await fs.mkdir(process.env.LLV_STATE_DIR!);
  ({ advanceMemoryImportWork, legacyMemoryGenerations, importTrialExcludes } = await import("./importLifecycle"));
  ({ candidateState } = await import("./importCuration"));
  await fs.writeFile(path.join(process.env.LLV_STATE_DIR!, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "delegatus", phase: "importing", importId: ID, importStartedAt: AT, changedAt: AT }));
});
afterEach(async () => { if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous; await fs.rm(root, { recursive: true, force: true }); resetProjectAliasesForTests(); });
const ports = () => ({ hostProject: PROJECT, projectForSlug: () => PROJECT, writer: async () => ({ kind: "unknown" as const, roleId: null }) });
const request = (delta = 0) => ({ importId: ID, previous: null, roots, at: at(delta) });
function expectHelperDiagnostics(stderr: string) {
  for (const line of stderr.trim().split("\n").filter(Boolean)) {
    expect(line.startsWith("[blocking-wait] "), stderr).toBe(true);
    expect(JSON.parse(line.slice("[blocking-wait] ".length))).toMatchObject({
      site: "state-write-lock", stateWait: { reason: "sqlite", outcome: "success" },
    });
  }
}
async function backup(body = "Inspect current ownership before changing a running worker.\n") {
  await fs.writeFile(path.join(memory, "topic.md"), body);
  await fs.writeFile(path.join(memory, "MEMORY.md"), "- [Topic](topic.md)\n");
  return runMemoryImportWork(request(), ports());
}
async function dispose(options: { room?: boolean; one?: boolean; id?: string } = {}) {
  const id = options.id ?? ID;
  const rows = readImportCandidates(id).candidates.filter(c => candidateState(c).state === "pending");
  const p = claimPass({ project: PROJECT, repoDir: null, now: NOW })!; expect(p).not.toBeNull();
  await readCuration(p, "imports");
  const selected = options.one ? rows.slice(0, 1) : rows;
  applyCuration(p, { scopes: [{ scope: "machine", revision: 0, order: [] }],
    drop: selected.map(c => ({ candidate: c.id, occurrences: c.occurrences.map(o => o.id), reason: options.room ? "no-reader" as const : "task-specific" as const, note: options.room ? "Only available room prevents keeping this seat note." : "This note narrates a finished task.", ...(options.room ? { forRoom: true } : {}) })),
    defer: rows.filter(c => !selected.includes(c)).map(c => ({ candidate: c.id, occurrences: c.occurrences.map(o => o.id) })) }, AT);
  patchPass(p.id, { state: "succeeded", endedAt: at(1) }); return p;
}
async function manifest() { return JSON.parse(await fs.readFile(path.join(readImportRecord(ID)!.backup, "manifest.json"), "utf8")) as ImportManifest; }

test("a project import offers its own notes and advances only after their curator dispositions", async () => {
  await fs.unlink(path.join(process.env.LLV_STATE_DIR!, "memory-source.json"));
  const foreign = path.join(roots.claudeHomes[0], "projects", "foreign", "memory");
  await fs.mkdir(foreign, { recursive: true });
  const note = "---\ntype: user\n---\nCheck the project’s queue before reserving work.\n";
  await fs.writeFile(path.join(memory, "topic.md"), note);
  await fs.writeFile(path.join(memory, "MEMORY.md"), "- [Topic](topic.md)\n");
  await fs.writeFile(path.join(foreign, "topic.md"), "A separate project’s note.\n");
  expect(await selectProjectMemorySource(PROJECT, null, () => true, AT)).toBeNull();
  const importId = readMemorySourceFile(PROJECT)!.importId!;
  const work = { ...request(10), importId, project: PROJECT };
  const fixture = { ...ports(), projectForSlug: (slug: string) => slug === "fixture" ? PROJECT : "foreign", legacy: async () => [] };
  const record = await advanceMemoryImportWork(work, fixture);
  expect(record).toMatchObject({ hostProject: PROJECT, project: PROJECT, files: 2, progress: { pendingLoadedParts: 1 } });
  expect(readMemorySourceFile(PROJECT)?.phase).toBe("importing");
  expect(selectImportBatch("foreign")).toBeNull();
  const rows = readImportCandidates(importId).candidates;
  expect(rows).toHaveLength(1);
  const [candidate] = rows;
  expect(candidate).toMatchObject({ suggestedScope: `project:${PROJECT}`, curationProject: PROJECT, body: note });
  const pass = claimPass({ project: PROJECT, repoDir: null, now: NOW })!;
  expect(pass.importBatch).toMatchObject({ importId, candidates: [candidate.id] });
  expect(pass.scopes).toContain(`project:${PROJECT}`);
  expect(pass.scopes).not.toContain("machine");
  await readCuration(pass, "imports");
  applyCuration(pass, { scopes: [{ scope: `project:${PROJECT}`, revision: 0, order: [] }],
    drop: [{ candidate: candidate.id, occurrences: candidate.occurrences.map(row => row.id), reason: "task-specific", note: "The rule belongs to a completed task." }] }, AT);
  patchPass(pass.id, { state: "succeeded", endedAt: at(1) });
  await advanceMemoryImportWork({ ...work, at: at(20) }, fixture);
  expect(readMemorySourceFile(PROJECT)).toMatchObject({ phase: "active", drainedAt: at(20) });
  expect(engineMemoryOff({ project: PROJECT })).toBe(true);
  expect(engineMemoryOff({ project: "foreign" })).toBe(false);
  expect(await fs.readFile(path.join(memory, "topic.md"), "utf8")).toBe(note);
  expect(await fs.readFile(path.join(foreign, "topic.md"), "utf8")).toBe("A separate project’s note.\n");
});

test.each(["configured", "manifest"] as const)("seatless folders join the installation project from its %s remote outside a checkout", async mode => {
  const { viewerRepositoryProjects } = await import("@/lib/projects/viewerRepository");
  const { default: metadata } = await import("../../../package.json");
  const packaged = path.join(root, "packaged"); await fs.mkdir(packaged);
  await fs.writeFile(path.join(memory, "topic.md"), "A note from a folder without its own seat.\n");
  const remote = "https://example.invalid/fixture/viewer.git";
  const expected = viewerRepositoryProjects(mode === "configured" ? remote : metadata.repository.url, packaged)[0];
  const code = `import {runMemoryImportWork} from ${JSON.stringify(path.join(import.meta.dir, "importWork.ts"))}; import {readImportCandidates} from ${JSON.stringify(path.join(import.meta.dir, "importStore.ts"))}; const record=await runMemoryImportWork(${JSON.stringify(request())},{projectForSlug:()=>"seatless-fixture"}); console.log(JSON.stringify({project:record.hostProject,curationProject:readImportCandidates(record.id).candidates[0].curationProject}));`;
  const child = Bun.spawn([process.execPath, "--eval", code], { cwd: packaged, env: { ...process.env, LLV_VIEWER_CANONICAL_REMOTE: mode === "configured" ? remote : undefined }, stdout: "pipe", stderr: "pipe" });
  const [output, errors, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, errors).toBe(0);
  expect(JSON.parse(output)).toEqual({ project: expected, curationProject: expected });
});

test.each(["fallback", "viewer", "explicit", "pending"] as const)("import host selection uses designated seats: %s", async mode => {
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  const { viewerRepositoryProjects } = await import("@/lib/projects/viewerRepository");
  const { default: metadata } = await import("../../../package.json");
  const viewer = viewerRepositoryProjects(process.env.LLV_VIEWER_CANONICAL_REMOTE?.trim() || metadata.repository.url, process.cwd())[0];
  function designate(project: string, active = true) {
    const clientRequestId = `import-seat-${project}`;
    const conversationId = `conversation_import_${project}`;
    expect(beginOrchestratorSeatIntent({ project, clientRequestId, conversationId, mode: "existing", mandate: "Fixture mandate", now: AT }).kind).toBe("begun");
    if (active) expect(completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: null, now: AT }).kind).toBe("activated");
  }
  designate(PROJECT, mode !== "pending");
  if (mode === "viewer") designate(viewer);
  const otherMemory = path.join(roots.claudeHomes[0], "projects", "other", "memory");
  await fs.mkdir(otherMemory, { recursive: true });
  await fs.writeFile(path.join(memory, "topic.md"), "Keep project guidance in its original scope.\n");
  await fs.writeFile(path.join(otherMemory, "topic.md"), "Check the current repository before changing shared defaults.\n");
  const record = await runMemoryImportWork(request(), {
    projectForSlug: slug => slug === "fixture" ? PROJECT : "seatless-fixture",
    ...(mode === "explicit" ? { hostProject: "explicit-host" } : {}),
  });
  const host = mode === "fallback" ? PROJECT : mode === "explicit" ? "explicit-host" : viewer;
  expect(record.hostProject).toBe(host);
  const candidates = readImportCandidates(ID).candidates;
  expect(candidates).toHaveLength(2);
  for (const candidate of candidates) {
    const origin = candidate.occurrences[0].project;
    expect(candidate.curationProject).toBe(origin === PROJECT && mode !== "pending" ? PROJECT : host);
  }
  // The persisted writer output is also readable by a fresh curation process.
  const code = `import {readImportRecord,readImportCandidates} from ${JSON.stringify(path.join(import.meta.dir, "importStore.ts"))}; console.log(JSON.stringify({host:readImportRecord(${JSON.stringify(ID)}).hostProject, projects:readImportCandidates(${JSON.stringify(ID)}).candidates.map(c=>c.curationProject).sort()}));`;
  const child = Bun.spawn([process.execPath, "--eval", code], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [output, errors, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, errors).toBe(0);
  expect(JSON.parse(output)).toEqual({ host, projects: candidates.map(c => c.curationProject).sort() });
});

test("an unrelated designated seat cannot host notes from a different selected project", async () => {
  const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
  const { viewerRepositoryProjects } = await import("@/lib/projects/viewerRepository");
  const { default: metadata } = await import("../../../package.json");
  const viewer = viewerRepositoryProjects(metadata.repository.url, process.cwd())[0];
  for (const project of ["unrelated-existing-project", "another-unrelated-project"]) {
    const clientRequestId = `import-seat-${project}`;
    const conversationId = `conversation_import_${project}`;
    expect(beginOrchestratorSeatIntent({ project, clientRequestId, conversationId, mode: "existing", mandate: "Fixture mandate", now: AT }).kind).toBe("begun");
    expect(completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: null, now: AT }).kind).toBe("activated");
  }
  await fs.writeFile(path.join(memory, "topic.md"), "A newcomer note belongs to the selected project.\n");

  const record = await runMemoryImportWork(request(), { projectForSlug: () => "newcomer-project" });

  expect(record.hostProject).toBe(viewer);
  expect(readImportCandidates(ID).candidates.map(candidate => candidate.curationProject)).toEqual([viewer]);
});

test("the flip waits for every loaded part and happens once; active follows the committed final scan", async () => {
  await backup("x".repeat(16384) + "Decisive instruction in the final bytes.\n");
  const before = await fs.readFile(path.join(memory, "topic.md"));
  await dispose({ one: true });
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => [] });
  expect(readMemorySourceFile()).toMatchObject({ phase: "importing" });
  expect(readImportRecord(ID)?.progress).toMatchObject({ files: 1, pendingFiles: 1, pendingParts: 2, pendingLoadedParts: 2, adopted: 0, dropped: 0 });
  const remaining = readImportCandidates(ID).candidates.filter(c => candidateState(c).state === "pending");
  const p = claimPass({ project: PROJECT, repoDir: null, now: NOW + 2 })!;
  await readCuration(p, "imports");
  applyCuration(p, { scopes: [{ scope: "machine", revision: 1, order: [] }], drop: remaining.map(c => ({ candidate: c.id, occurrences: c.occurrences.map(o => o.id), reason: "task-specific", note: "The rest also narrates the same completed task." })) }, at(2));
  patchPass(p.id, { state: "succeeded", endedAt: at(3) });
  await advanceMemoryImportWork(request(20), { ...ports(), legacy: async () => [], afterScan: async () => {
    expect(readMemorySourceFile()).toMatchObject({ phase: "draining", flippedAt: at(20) });
    expect(readMemorySourceFile()?.drainedAt).toBeUndefined(); expect((await manifest()).files.length).toBeGreaterThan(0);
  } });
  expect(readMemorySourceFile()).toMatchObject({ phase: "active", flippedAt: at(20), drainedAt: at(20) });
  await advanceMemoryImportWork(request(30), { ...ports(), legacy: async () => { throw Error("active imports do no more scans"); } });
  expect(readMemorySourceFile()?.flippedAt).toBe(at(20)); expect(await fs.readFile(path.join(memory, "topic.md"))).toEqual(before);
});

test("a legacy Claude writer holds the drain and its retirement scan imports the note written after the first scan", async () => {
  await backup(); await dispose();
  let legacy = ["legacy-claude"];
  const lifecycle = { ...ports(), legacy: async () => legacy };
  await advanceMemoryImportWork(request(10), lifecycle);
  expect(readMemorySourceFile()).toMatchObject({ phase: "draining", flippedAt: at(10) });
  expect(readMemorySourceFile()?.drainedAt).toBeUndefined();
  const late = "A legacy writer changed the note after the first scan.\n";
  await fs.writeFile(path.join(memory, "topic.md"), late);
  await advanceMemoryImportWork(request(20), lifecycle);
  expect(readImportCandidates(ID).candidates.some(c => c.body === late)).toBe(false);
  legacy = [];
  await advanceMemoryImportWork(request(30), { ...lifecycle, afterScan: async () => {
    expect(readMemorySourceFile()?.drainedAt).toBeUndefined();
    const candidate = readImportCandidates(ID).candidates.find(c => c.body === late)!; expect(candidate).toBeDefined();
    const file = (await manifest()).files.findLast(f => f.sha256 === candidate.occurrences[0].sha256)!;
    expect(sha(await fs.readFile(path.join(readImportRecord(ID)!.backup, file.copy)))).toBe(file.sha256);
  } });
  expect(readMemorySourceFile()).toMatchObject({ phase: "active", drainedAt: at(30) });
  expect(candidateState(readImportCandidates(ID).candidates.find(c => c.body === late)!).state).toBe("pending");
  expect(await fs.readFile(path.join(memory, "topic.md"), "utf8")).toBe(late);
  expect(importTrialExcludes(readImportRecord(ID)!, ["legacy-claude"])).toBe(true);
  expect(importTrialExcludes(readImportRecord(ID)!, ["new-generation"])).toBe(false);
});

test("a whitespace-only rescan adds its occurrence to every canonical part offered to the curator", async () => {
  const instructions = Array.from({ length: 160 }, (_, index) =>
    index === 159 ? "Final condition: verify the decisive tail." : `Rule ${String(index).padStart(3, "0")}: check owner.`);
  const initial = instructions.join(" ".repeat(110));
  const compact = instructions.join(" ");
  await backup(initial); const original = readImportCandidates(ID).candidates;
  expect(original.length).toBeGreaterThan(1);
  expect(original.every(row => row.part.of === original.length)).toBe(true);
  const originalOccurrence = original[0].occurrences[0].id;
  await dispose();
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => ["legacy-claude"] });
  await fs.writeFile(path.join(memory, "topic.md"), compact);
  await advanceMemoryImportWork(request(20), { ...ports(), legacy: async () => [] });

  const pending = readImportCandidates(ID).candidates.filter(row => row.group === original[0].group);
  const addedOccurrence = pending[0].occurrences.find(item => item.id !== originalOccurrence)!.id;
  expect(pending).toHaveLength(original.length);
  expect(pending.map(row => row.part.index)).toEqual(original.map(row => row.part.index));
  expect(pending.every(row => row.occurrences.some(item => item.id === addedOccurrence))).toBe(true);
  expect(pending.flatMap(row => row.occurrences.filter(item => item.id === addedOccurrence))).toHaveLength(pending.length);

  const pass = claimPass({ project: PROJECT, repoDir: null, now: NOW + 30 })!;
  const offered = await readCuration(pass, "imports");
  expect("candidates" in offered ? offered.candidates.filter(row => row.group === original[0].group).map(row => row.body).join("") : "").toBe(initial);
  expect(JSON.stringify(offered)).toContain("Final condition: verify the decisive tail.");
});

test("retry rebuilds an interrupted group from its original backup topology before completing both manifest copies", async () => {
  const instructions = Array.from({ length: 120 }, (_, index) =>
    index === 119 ? "Final condition: verify the decisive tail." : `Rule ${String(index).padStart(3, "0")}: verify the owner before mutation.`);
  await backup("Already imported baseline note.\n"); await dispose();
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => ["legacy-claude"] });

  for (let index = 0; index < 39; index++) {
    await fs.writeFile(path.join(memory, `a-${String(index).padStart(2, "0")}.md`), `Independent note ${index}: verify ownership before mutation.\n`);
  }
  const expanded = instructions.join(" ".repeat(110));
  const compact = instructions.join(" ");
  await fs.writeFile(path.join(memory, "z-long.md"), expanded);
  const { injectStateWriteFaultForTests } = await import("@/lib/state/sqliteStateStore");
  try {
    await expect(advanceMemoryImportWork(request(20), { ...ports(), legacy: async () => [], beforeCandidateBatch: index => {
      if (index === 1) injectStateWriteFaultForTests({ site: "commit", collection: "role_memory_import", times: 1, error: Error("second candidate batch refused") });
    } })).rejects.toThrow(/second candidate batch refused/);
  } finally { injectStateWriteFaultForTests(null); }

  const partial = readImportCandidates(ID).candidates.filter(row => row.title === "z-long.md");
  expect(partial).toHaveLength(1);
  expect(partial[0].part).toMatchObject({ index: 0, of: 3 });
  await fs.writeFile(path.join(memory, "z-long.md"), compact);
  await advanceMemoryImportWork(request(30), { ...ports(), legacy: async () => [] });

  const repaired = readImportCandidates(ID).candidates.filter(row => row.title === "z-long.md").sort((a, b) => a.part.index - b.part.index);
  expect(repaired).toHaveLength(3);
  expect(repaired.map(row => row.part.index)).toEqual([0, 1, 2]);
  expect(repaired.every(row => row.part.of === 3)).toBe(true);
  const occurrenceIds = new Set(repaired.flatMap(row => row.occurrences.map(item => item.id)));
  expect(occurrenceIds.size).toBe(2);
  expect(repaired.every(row => row.occurrences.map(item => item.id).sort().join() === [...occurrenceIds].sort().join())).toBe(true);
  const pass = claimPass({ project: PROJECT, repoDir: null, now: NOW + 40 })!;
  const offered = await readCuration(pass, "imports");
  const offeredParts = "candidates" in offered ? offered.candidates.filter(row => row.group === repaired[0].group).sort((a, b) => a.part.index - b.part.index) : [];
  expect(offeredParts.map(row => row.part.index)).toEqual([0, 1, 2]);
  expect(offeredParts.map(row => row.body).join("")).toBe(expanded);
  expect(offeredParts.map(row => row.occurrences.flatMap(item => item.id)).flat().filter((id, index, all) => all.indexOf(id) === index).sort()).toEqual([...occurrenceIds].sort());
  expect(JSON.stringify(offered)).toContain("Final condition: verify the decisive tail.");
  const copies = (await manifest()).files.filter(entry => entry.file.endsWith("z-long.md"));
  expect(copies).toHaveLength(2);
  expect(copies.every(entry => entry.candidatesComplete === true)).toBe(true);
});

test("a retirement during a scan owes another final scan; failed scans never start the trial", async () => {
  await backup(); await dispose(); let legacy = ["legacy-claude"];
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => legacy, afterScan: async () => {
    legacy = []; await fs.writeFile(path.join(memory, "topic.md"), "A write landed after the scan committed.\n");
  } });
  expect(readMemorySourceFile()?.phase).toBe("draining"); expect(readMemorySourceFile()?.drainedAt).toBeUndefined();
  await expect(advanceMemoryImportWork(request(20), { ...ports(), legacy: async () => legacy, afterCopy: async copy => { await fs.writeFile(copy, "bad copy"); } })).rejects.toThrow(/integrity/);
  expect(readMemorySourceFile()?.drainedAt).toBeUndefined();
  expect(readImportRecord(ID)?.reason).toBe("integrity");
  await advanceMemoryImportWork(request(30), { ...ports(), legacy: async () => [] });
  expect(readMemorySourceFile()?.phase).toBe("active");
  expect(readImportRecord(ID)?.reason).toBeUndefined();
  expect(readImportCandidates(ID).candidates.some(c => c.body === "A write landed after the scan committed.\n")).toBe(true);
});

test("a candidate batch failure replays its verified manifest copy before the drain completes", async () => {
  const { injectStateWriteFaultForTests } = await import("@/lib/state/sqliteStateStore");
  await backup(); await dispose();
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => ["legacy-claude"] });
  const late = "A late write survives candidate persistence failure.\n";
  await fs.writeFile(path.join(memory, "topic.md"), late);
  try {
    await expect(advanceMemoryImportWork(request(20), { ...ports(), legacy: async () => [], phase: phase => {
      if (phase === "candidates") injectStateWriteFaultForTests({ site: "commit", collection: "role_memory_import", times: 1, error: Error("candidate commit refused") });
    } })).rejects.toThrow(/candidate commit refused/);
  } finally { injectStateWriteFaultForTests(null); }
  expect(readImportCandidates(ID).candidates.some(candidate => candidate.body === late)).toBe(false);
  expect((await manifest()).files.find(entry => entry.sha256 === sha(Buffer.from(late)))?.candidatesComplete).toBeUndefined();
  await advanceMemoryImportWork(request(30), { ...ports(), legacy: async () => [] });
  expect(readImportCandidates(ID).candidates.some(candidate => candidate.body === late)).toBe(true);
  expect((await manifest()).files.find(entry => entry.sha256 === sha(Buffer.from(late)))?.candidatesComplete).toBe(true);
  expect(readMemorySourceFile()?.phase).toBe("active");
});

test("the fallback scan is durable across a fresh helper process and reversal leaves stores intact", async () => {
  await backup(); await dispose();
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => ["legacy-claude"] });
  const late = "A durable fallback scan catches this changed file.\n";
  await fs.writeFile(path.join(memory, "topic.md"), late);
  const code = `import {advanceMemoryImportWork} from ${JSON.stringify(path.join(import.meta.dir, "importLifecycle.ts"))}; await advanceMemoryImportWork(${JSON.stringify(request(30 * 60_000 + 11))},{hostProject:${JSON.stringify(PROJECT)},projectForSlug:()=>${JSON.stringify(PROJECT)},legacy:async()=>["legacy-claude"]});`;
  const child = Bun.spawn([process.execPath, "--eval", code], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ stdout, exit }).toEqual({ stdout: "", exit: 0 });
  expectHelperDiagnostics(stderr);
  expect(readImportCandidates(ID).candidates.some(c => c.body === late)).toBe(true);
  expect(readMemorySourceFile()?.phase).toBe("draining");
  expect(setMemorySource("engines", at(40 * 60_000))).toBeNull();
  expect(await fs.readFile(path.join(memory, "topic.md"), "utf8")).toBe(late);
  await expect(advanceMemoryImportWork(request(50 * 60_000), ports())).rejects.toThrow(/source changed/);
  expect(readMemorySourceFile()?.source).toBe("engines");
});

test("generation evidence counts only live non-clean Claude starts before the flip; Codex never holds the drain", () => {
  const make = (id: string, engine: "claude" | "codex", cleanMemory = false, createdAt = AT, archivedAt: string | null = null) => {
    const pathname = path.join(root, id + ".jsonl");
    const generation = { id, path: pathname, launchProfile: { ...emptyLaunchProfile({ cwd: root }), cleanMemory }, createdAt, archivedAt, host: null, accountId: null, historyHash: null };
    return { conversation: { id: `conversation_${id}`, engine, generations: [generation] }, entry: { artifactPath: pathname, structuredHost: { process: captureProcessIdentity(process.pid) } } };
  };
  const snapshot = { conversations: {}, entries: {} } as Pick<RegistryFile, "conversations" | "entries">;
  for (const [id, engine, clean, created, archived] of [["legacy", "claude", false, AT, null], ["codex", "codex", false, AT, null], ["clean", "claude", true, AT, null], ["new", "claude", false, at(20), null], ["retired", "claude", false, AT, at(5)]] as const) {
    const { conversation, entry } = make(id, engine, clean, created, archived);
    snapshot.conversations[conversation.id as keyof typeof snapshot.conversations] = conversation as RegistryFile["conversations"][string];
    snapshot.entries[`${engine}:${id}`] = entry as RegistryFile["entries"][string];
  }
  expect(legacyMemoryGenerations(snapshot, at(10))).toEqual(["legacy"]);
});

test("a second import skips dispositioned hashes, but fully undone drops are offered again", async () => {
  await backup(); const p = await dispose(); expect(setMemorySource("engines", at(10))).toBeNull();
  const second = "second-import";
  await fs.writeFile(path.join(process.env.LLV_STATE_DIR!, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "delegatus", phase: "importing", importId: second, changedAt: at(20) }));
  await runMemoryImportWork({ ...request(20), importId: second }, ports());
  expect(readImportCandidates(second).candidates.every(c => candidateState(c).state === "dropped")).toBe(true);
  revertCuratorPass(p.id, at(30));
  const third = "third-import";
  await fs.writeFile(path.join(process.env.LLV_STATE_DIR!, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "delegatus", phase: "importing", importId: third, changedAt: at(40) }));
  await runMemoryImportWork({ ...request(40), importId: third }, ports());
  expect(readImportCandidates(third).candidates.every(c => candidateState(c).state === "pending")).toBe(true);
});

test("the orchestrator target rises only after its project's completed import records a seat room drop", async () => {
  await backup("---\ntype: feedback\nsession: seat\n---\nInspect the board before assigning another lane.\n");
  // Attribute the fixture note as a seat before the curator receives it.
  const { importCollection } = await import("./importStore");
  const candidate = readImportCandidates(ID).candidates[0];
  importCollection()!.boundedPatch(2, tx => tx.put({ ...candidate, suggestedScope: roleScope(PROJECT, "orchestrator"), occurrences: candidate.occurrences.map(o => ({ ...o, writer: { kind: "seat", roleId: "orchestrator" } })) }));
  const originalScope = roleScope(PROJECT, "orchestrator");
  const target = (scope: string) => {
    const row = roleMemoryCollection()?.get(`s:${scope}`);
    return row?.kind === "scope" ? row.fourScopeTarget : undefined;
  };
  expect(target(originalScope)).toBeUndefined();
  await dispose({ room: true });
  expect(target(originalScope)).toBeUndefined();
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => [] });
  expect(target(originalScope)).toBe(24_000);
  expect(target(roleScope("another-project", "orchestrator"))).toBeUndefined();
  const code = `import {roleMemoryCollection} from ${JSON.stringify(path.join(import.meta.dir, "roleStore.ts"))}; const row = roleMemoryCollection()?.get(${JSON.stringify(`s:${originalScope}`)}); console.log(row?.kind === "scope" ? row.fourScopeTarget : null);`;
  const child = Bun.spawn([process.execPath, "--eval", code], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, errors, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ output: output.trim(), exit }).toEqual({ output: "24000", exit: 0 });
  expectHelperDiagnostics(errors);
  expect(persistProjectAliases([{ source: PROJECT, target: "renamed-import-fixture", displayName: "Renamed fixture" }])).toBe(true);
  expect(target(originalScope)).toBe(24_000);
  joinMovedScopes(at(20));
  expect(target(roleScope("renamed-import-fixture", "orchestrator"))).toBe(24_000);
  expect(target(originalScope)).toBeUndefined();
});

test("an operator reversal or undo after the legacy await prevents a stale flip", async () => {
  await backup(); const pass = await dispose();
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => {
    revertCuratorPass(pass.id, at(5)); return [];
  } });
  expect(readMemorySourceFile()?.phase).toBe("importing");
  expect(readImportCandidates(ID).candidates.every(c => candidateState(c).state === "pending")).toBe(true);
  await expect(advanceMemoryImportWork(request(20), { ...ports(), legacy: async () => { setMemorySource("engines", at(15)); return []; } })).resolves.toBeDefined();
  // Pending loaded candidates prevent reaching the injected legacy probe.
  expect(readMemorySourceFile()?.source).toBe("delegatus");
});

test("an undo after the boundary record commit prevents the source flip", async () => {
  await backup(); const pass = await dispose();
  const { importCollection } = await import("./importStore");
  const collection = importCollection()!;
  const original = collection.boundedPatch.bind(collection);
  let undone = false;
  collection.boundedPatch = ((...args: Parameters<typeof collection.boundedPatch>) => {
    const result = original(...args);
    if (!undone && readImportRecord(ID)?.flippedAt) {
      undone = true;
      revertCuratorPass(pass.id, at(5));
    }
    return result;
  }) as typeof collection.boundedPatch;
  try {
    await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => [] });
  } finally { collection.boundedPatch = original; }
  expect(undone).toBe(true);
  expect(readMemorySourceFile()?.phase).toBe("importing");
  expect(readImportCandidates(ID).candidates.every(candidate => candidateState(candidate).state === "pending")).toBe(true);
});

test("a reversal after an awaited host lookup preserves the operator's later choice", async () => {
  await backup(); await dispose();
  await expect(advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => { setMemorySource("engines", at(5)); return []; } })).rejects.toThrow(/source changed/);
  expect(readMemorySourceFile()?.source).toBe("engines");
  expect(readMemorySourceFile()?.flippedAt).toBeUndefined();
});

test("a day-old drain asks only its host project's seat for a decision and never rotates a process", async () => {
  const { memoryImportDrainSignal } = await import("./importStatus");
  await backup(); await dispose();
  await advanceMemoryImportWork(request(10), { ...ports(), legacy: async () => ["legacy-claude"] });
  expect(memoryImportDrainSignal(PROJECT, NOW + 24 * 60 * 60_000 + 9)).toEqual([]);
  expect(memoryImportDrainSignal("other-project", NOW + 24 * 60 * 60_000 + 11)).toEqual([]);
  const signals = memoryImportDrainSignal(PROJECT, NOW + 24 * 60 * 60_000 + 11);
  expect(signals).toHaveLength(1); expect(signals[0].label).toContain("decision form");
  expect(readMemorySourceFile()?.phase).toBe("draining"); expect(readMemorySourceFile()?.drainedAt).toBeUndefined();
});

test("a room drop after the trial opened keeps the pre-trial budget", async () => {
  await backup();
  const { importCollection } = await import("./importStore");
  const candidate = readImportCandidates(ID).candidates[0];
  importCollection()!.boundedPatch(2, tx => tx.put({ ...candidate, occurrences: candidate.occurrences.map(o => ({ ...o, writer: { kind: "seat", roleId: "orchestrator" } })) }));
  await fs.writeFile(path.join(process.env.LLV_STATE_DIR!, "memory-source.json"), JSON.stringify({ schemaVersion: 1, source: "delegatus", phase: "active", importId: ID, changedAt: AT, flippedAt: AT, drainedAt: AT }));
  await dispose({ room: true });
  await advanceMemoryImportWork(request(10), ports());
  const scope = roleMemoryCollection()?.get(`s:${roleScope(PROJECT, "orchestrator")}`);
  expect(scope?.kind === "scope" ? scope.fourScopeTarget : undefined).toBeUndefined();
});
