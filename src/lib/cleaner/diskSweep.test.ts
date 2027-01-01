import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AgentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { buildPipeline, pipelineIdentity, savePipelines } from "@/lib/pipelines/store";
import { AttemptTempStore } from "@/lib/runtime/attemptTempRetention";
import { finishedLane } from "@/lib/runtime/attemptTempRetention.testSupport";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { createCleanerJournal, cleanerJournalFile, diskCleanerStateFile } from "./diskJournal";
import { OWNERS_UNREADABLE_HOLD, ProcessOwnersUnreadable, runCleanerSweep } from "./diskSweep";
import * as attemptTempFilesystem from "@/lib/runtime/attemptTempFilesystem";
import { diskCleanerAllowed } from "./diskState";
import { createTask } from "@/lib/tasks/commands";
import { saveTasks } from "@/lib/tasks/store";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { projectAliasStore } from "@/lib/projects/persistence";
import { Database } from "bun:sqlite";

test("a deferred Cleaner pass loses authority when the configured mode changes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-mode-change-"));
  const saved = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, PORT: process.env.PORT, LLV_CLEANER: process.env.LLV_CLEANER,
    LLV_TEMP_SWEEP: process.env.LLV_TEMP_SWEEP };
  process.env.LLV_STATE_DIR = path.join(root, "state"); delete process.env.PORT;
  process.env.LLV_TEMP_SWEEP = "on";
  const id = createHash("sha256").update("cleaner mode-change fixture").digest("hex").slice(0, 36);
  try {
    const kept = statePath("scratch", "llv-stage-mode01"); fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(kept, "payload"), "preserve");
    createCleanerJournal(id);
    const writePass = (mode: "on" | "dry-run") => writeJsonDurably(diskCleanerStateFile(), {
      id, startedAt: 1, project: "fixture", mode, episode: null, before: [],
    });
    for (const [stored, current] of [["on", "dry-run"], ["dry-run", "on"]] as const) {
      writePass(stored);
      process.env.LLV_CLEANER = stored === "dry-run" ? "dry-run" : "on";
      expect(diskCleanerAllowed(id, { project: "fixture", mode: stored })).toBeTrue();
      process.env.LLV_CLEANER = current;
      expect(diskCleanerAllowed(id, { project: "fixture", mode: stored })).toBeFalse();
      await runCleanerSweep({ id, class: "attempt-temp", after: "" }, { scan: () => ({ ownNamespace: "fixture", processes: [] }) });
      expect(fs.readFileSync(path.join(kept, "payload"), "utf8")).toBe("preserve");
      expect(fs.readFileSync(cleanerJournalFile(id), "utf8")).toBe("");
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("guarded scratch sweep removes only quiet, unreferenced roots owned by the pass project", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-scratch-"));
  const saved = { state: process.env.LLV_STATE_DIR, port: process.env.PORT, cleaner: process.env.LLV_CLEANER };
  process.env.LLV_STATE_DIR = path.join(root, "state");
  delete process.env.PORT;
  delete process.env.LLV_CLEANER;
  const now = Date.UTC(2031, 10, 23), closed = new Date(now - 5 * 3600_000).toISOString();
  const id = createHash("sha256").update("cleaner scratch fixture").digest("hex").slice(0, 36);
  const scan = { ownNamespace: "fixture", processes: [] as Array<{ pid: number; namespace: string; stamped: boolean; cwd?: string; paths: string[] }> };
  let openFd: number | undefined;
  try {
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const closedLane = finishedLane(repo, closed);
    closedLane.runs = [{ stageId: "build", attempts: [{
      n: 1, state: "passed", launchId: "fixture-launch", effectiveRole: closedLane.stages[0]!.effectiveRole,
      conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: closed, completedAt: closed,
      input: null, activatedBy: null, output: null, verdict: null, error: null,
    }] }];
    const parked = { ...closedLane, ...pipelineIdentity("parked-fixture", closedLane.task, repo),
      id: "parked-fixture", state: "paused", pausedState: "running", closedAt: null } as const;
    // Both the terminal producer and an established paused consumer lost their checkouts.
    expect(fs.existsSync(parked.worktreeDir!)).toBeFalse();
    expect(fs.existsSync(closedLane.worktreeDir!)).toBeFalse();
    const foreign = { ...closedLane, ...pipelineIdentity("foreign-fixture", closedLane.task, repo),
      id: "foreign-fixture", project: "foreign-project" };
    const alias = { ...closedLane, ...pipelineIdentity("alias-fixture", closedLane.task, repo),
      id: "alias-fixture", project: "old-fixture-project" };
    const rebound = { ...closedLane, ...pipelineIdentity("rebound-fixture", closedLane.task, repo),
      id: "rebound-fixture", project: "moving-fixture-project" };
    expect(persistProjectAliases([alias, rebound].map(lane => ({
      source: lane.project, target: closedLane.project, displayName: "Fixture",
    })))).toBeTrue();
    savePipelines([closedLane, parked, foreign, alias, rebound]);
    const store = new AttemptTempStore();
    const cases = ["clear", "alias", "live", "recent", "open-fd", "git", "keep", "foreign", "unknown", "rebound"] as const;
    const lanes: Partial<Record<typeof cases[number], typeof closedLane>> = { live: parked, foreign, alias, rebound };
    const dirs = new Map<typeof cases[number], string>();
    try {
      for (const [index, name] of cases.entries()) {
        const directory = statePath("scratch", `llv-stage-${String(index).padStart(6, "0")}`);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const file = path.join(directory, "payload");
        fs.writeFileSync(file, "data");
        if (name === "git") fs.mkdirSync(path.join(directory, ".git"));
        if (name === "keep") fs.writeFileSync(path.join(directory, ".delegatus-keep"), "");
        if (name === "recent") fs.utimesSync(file, new Date(now - 1000), new Date(now - 1000));
        if (name === "open-fd") {
          openFd = fs.openSync(file, "r");
          scan.processes.push({ pid: process.pid, namespace: "fixture", stamped: false,
            cwd: repo, paths: [repo, fs.readlinkSync(`/proc/self/fd/${openFd}`)] });
        }
        const lane = lanes[name] ?? closedLane;
        store.register({ directory, pipelineId: lane.id,
          launchId: name === "unknown" ? "unbound-launch" : "fixture-launch", retainUntilClose: false, createdAt: now - 86400_000 });
        dirs.set(name, directory);
      }
    } finally { store.close(); }
    createCleanerJournal(id);
    writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now, project: "fixture", mode: "on", episode: null, before: [] });
    const movingRoot = dirs.get("rebound")!, inode = fs.lstatSync(movingRoot).ino;
    let reboundWhileQuarantined = false;
    const result = await runCleanerSweep({ id, class: "attempt-temp", after: "" }, {
      scan: () => scan, now: () => now, containerReferences: async roots => {
        if (!reboundWhileQuarantined && roots.includes(movingRoot) && !fs.existsSync(movingRoot)) {
          projectAliasStore.mutate(statePath("project-aliases.json"), current => ({
            next: { ...current, aliases: { ...current.aliases, [rebound.project]: foreign.project } }, result: undefined,
          }));
          reboundWhileQuarantined = true;
        }
        return true;
      },
    });
    expect(result.errors, JSON.stringify(result.kept)).toBe(0);
    // Progress counts the roots this page removed, never a refused attempt.
    expect(result.removed).toBe(2);
    expect(reboundWhileQuarantined).toBeTrue();
    expect(fs.lstatSync(movingRoot).ino).toBe(inode);
    expect(fs.existsSync(dirs.get("clear")!), JSON.stringify(result.kept)).toBe(false);
    expect(fs.existsSync(dirs.get("alias")!), JSON.stringify(result.kept)).toBe(false);
    for (const name of cases.slice(2)) expect(fs.existsSync(dirs.get(name)!)).toBe(true);
    for (const name of ["foreign", "unknown"] as const) expect(result.kept).toContainEqual(expect.objectContaining({
      path: dirs.get(name), reason: "scratch owner project unproven or outside Cleaner pass",
    }));
    expect(result.kept.map(row => row.reason).join("\n")).toContain("touched within three hours");
    const rows = fs.readFileSync(cleanerJournalFile(id), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(rows.slice(0, 4)).toEqual((["clear", "alias"] as const).flatMap(name => ["intent", "removed"].map(phase => expect.objectContaining({
      phase, class: "attempt-temp", path: dirs.get(name), bytes: expect.any(Number), proof: expect.stringContaining("settled lane"),
    }))));
    expect(rows.slice(4)).toEqual(["intent", "refused"].map(phase => expect.objectContaining({ phase, path: movingRoot })));
    // A new installation pass admits a proven foreign owner, while an
    // unbound launch and an open lane stay protected.
    const next = createHash("sha256").update("installation scope").digest("hex").slice(0, 36);
    createCleanerJournal(next);
    writeJsonDurably(diskCleanerStateFile(), { id: next, startedAt: now, project: "fixture", mode: "on",
      scratchScope: "installation", episode: null, before: [] });
    expect(diskCleanerAllowed(next, { project: "fixture", mode: "on" })).toBeFalse();
    const all = await runCleanerSweep({ id: next, class: "attempt-temp", after: "" },
      { scan: () => scan, now: () => now, containerReferences: async () => true });
    expect(fs.existsSync(dirs.get("foreign")!), JSON.stringify(all.kept)).toBeFalse();
    for (const name of ["unknown", "live", "open-fd", "keep", "git"] as const)
      expect(fs.existsSync(dirs.get(name)!)).toBeTrue();
  } finally {
    if (openFd !== undefined) fs.closeSync(openFd);
    closeAgentRegistryForTests();
    for (const [key, value] of Object.entries({ LLV_STATE_DIR: saved.state, PORT: saved.port, LLV_CLEANER: saved.cleaner })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform !== "linux")("an open lane working above the scratch namespace holds no finished root, and one working inside names itself", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-lanes-")));
  const saved = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, PORT: process.env.PORT, LLV_CLEANER: process.env.LLV_CLEANER };
  process.env.LLV_STATE_DIR = path.join(root, "state"); delete process.env.PORT; delete process.env.LLV_CLEANER;
  const now = Date.UTC(2031, 10, 23), closed = new Date(now - 5 * 3600_000).toISOString();
  const id = createHash("sha256").update("cleaner lane directories fixture").digest("hex").slice(0, 36);
  try {
    const lane = finishedLane(root, closed);
    lane.runs = [{ stageId: "build", attempts: [{
      n: 1, state: "passed", launchId: "fixture-launch", effectiveRole: lane.stages[0]!.effectiveRole,
      conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: closed, completedAt: closed,
      input: null, activatedBy: null, output: null, verdict: null, error: null,
    }] }];
    const names = ["clear", "renumbered", "inside", "dependency"] as const;
    const directories = Object.fromEntries(names.map((name, index) => [name, statePath("scratch", `llv-stage-lane0${index}`)])) as Record<typeof names[number], string>;
    const openIn = (key: string, repoDir: string) => ({ ...lane, ...pipelineIdentity(key, lane.task, repoDir), id: key, repoDir,
      state: "paused" as const, pausedState: "running" as const, closedAt: null });
    // A planned checkout path above the scratch namespace exercises the
    // directory-use rule before provisioning, like a lane opened from home.
    const above = buildPipeline({ id: "lane-above", task: lane.task, project: lane.project, repoDir: root,
      stages: lane.stages, srcPath: null, srcConversationId: null, now: closed });
    const inside = openIn("lane-inside", path.join(directories.inside, "checkout"));
    const dependencyRepo = path.join(root, "paused-dependency-repository");
    const dependencyConsumer = openIn("lane-dependency", dependencyRepo);
    for (const consumer of [inside, dependencyConsumer]) {
      fs.mkdirSync(path.join(consumer.repoDir, ".git"), { recursive: true });
      fs.mkdirSync(path.join(consumer.worktreeDir!, ".git"), { recursive: true });
    }
    savePipelines([lane, above, inside, dependencyConsumer]);
    const store = new AttemptTempStore();
    try {
      for (const name of names) {
        const directory = directories[name];
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(directory, "payload"), "data");
        if (name === "dependency") {
          const link = path.join(dependencyRepo, "node_modules", "producer-payload");
          fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(directory, link, "dir");
        }
        store.register({ directory, pipelineId: lane.id, launchId: "fixture-launch", retainUntilClose: false, createdAt: now - 86400_000 });
      }
    } finally { store.close(); }
    const recorded = fs.lstatSync(directories.renumbered);
    const database = new Database(statePath("attempt-temp.sqlite"));
    try { database.query("UPDATE roots SET identity=? WHERE directory=?").run(`${recorded.dev + 1}:${recorded.ino}`, directories.renumbered); }
    finally { database.close(); }
    createCleanerJournal(id);
    writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now, project: "fixture", mode: "on", episode: null, before: [] });
    const reads = spyOn(AgentRegistry.prototype, "worktreeProtectionSnapshot");
    let registryReads = 0;
    const result = await runCleanerSweep({ id, class: "attempt-temp", after: "" }, {
      scan: () => ({ ownNamespace: "fixture", processes: [] }), containerReferences: async () => true, now: () => now })
      .finally(() => { registryReads = reads.mock.calls.length; reads.mockRestore(); });
    expect(result.errors, JSON.stringify(result.kept)).toBe(0);
    expect(names.map(name => fs.existsSync(directories[name])), JSON.stringify(result.kept)).toEqual([false, false, true, true]);
    expect(result.kept).toContainEqual(expect.objectContaining({ path: directories.inside, reason: "an open lane or live conversation works inside the root" }));
    expect(result.kept.some(row => row.path === directories.dependency && row.reason.includes("checkout"))).toBeTrue();
    // One unchanged registry is read once for the whole slice.
    expect(registryReads).toBe(1);
  } finally {
    closeAgentRegistryForTests();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform !== "linux")("aged evidence is reclaimed while a task link and a recent write keep their copies", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-evidence-"));
  const saved = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, PORT: process.env.PORT, LLV_CLEANER: process.env.LLV_CLEANER };
  process.env.LLV_STATE_DIR = path.join(root, "state");
  delete process.env.PORT;
  delete process.env.LLV_CLEANER;
  const now = Date.UTC(2031, 10, 23), day = 86400_000;
  const closed = new Date(now - 8 * day).toISOString();
  const id = createHash("sha256").update("cleaner evidence fixture").digest("hex").slice(0, 36);
  try {
    const cases = ["old", "task-linked", "recent"];
    const lanes = cases.map(name => {
      const lane = finishedLane(root, closed), id = `lane-${name}`;
      return { ...lane, ...pipelineIdentity(id, lane.task, lane.repoDir), id };
    });
    savePipelines(lanes);
    const evidence = Object.fromEntries(lanes.map((lane, index) => {
      const directory = statePath("evidence", lane.id, "build");
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(directory, "screen.txt");
      fs.writeFileSync(file, "fixture");
      const age = new Date(index === 2 ? now - day : now - 8 * day);
      fs.utimesSync(file, age, age);
      fs.utimesSync(directory, age, age);
      return [cases[index]!, directory];
    }));
    const task = createTask([], { project: "fixture", text: "Review retained evidence", placement: "unplaced",
      details: "See evidence/lane-task-linked/build/screen.txt" }, [], { id: () => "open-fixture-task", now: () => closed });
    if (!task.ok) throw new Error(task.error);
    saveTasks(task.tasks, statePath("tasks.json"));
    createCleanerJournal(id);
    writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now, project: "fixture", mode: "on", episode: null, before: [] });
    const holds = [];
    for (let i = 0; i < 4; i++) {
      const report = await runCleanerSweep({ id, class: "evidence" }, { scan: () => ({ ownNamespace: "fixture", processes: [] }),
        containerReferences: async () => true, now: () => now + i * 1000 });
      expect(report.errors, JSON.stringify(report.kept)).toBe(0);
      holds.push(...report.kept);
    }
    expect(fs.existsSync(evidence.old!), JSON.stringify(holds)).toBe(false);
    expect(fs.existsSync(evidence["task-linked"]!)).toBe(true);
    expect(fs.existsSync(evidence.recent!)).toBe(true);
    expect(holds).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: evidence["task-linked"], reason: "referenced by an open task" }),
      expect.objectContaining({ path: evidence.recent, reason: "evidence touched within seven days" }),
    ]));
    const oldLaneFolder = path.dirname(evidence.old!);
    expect(fs.existsSync(oldLaneFolder)).toBe(false);
    expect(fs.readFileSync(cleanerJournalFile(id), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)))
      .toEqual([evidence.old, oldLaneFolder].flatMap(directory => ["intent", "removed"].map(phase =>
        expect.objectContaining({ phase, class: "evidence", path: directory }))));
  } finally {
    closeAgentRegistryForTests();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform !== "linux")("a bare Git evidence repository is preserved while adjacent aged evidence is reclaimed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-bare-evidence-"));
  const saved = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, PORT: process.env.PORT, LLV_CLEANER: process.env.LLV_CLEANER };
  process.env.LLV_STATE_DIR = path.join(root, "state"); delete process.env.PORT; delete process.env.LLV_CLEANER;
  const now = Date.UTC(2031, 10, 23), closed = new Date(now - 8 * 86400_000).toISOString();
  const id = createHash("sha256").update("bare evidence fixture").digest("hex").slice(0, 36);
  try {
    const lane = finishedLane(root, closed);
    savePipelines([{ ...lane, ...pipelineIdentity("lane-bare", lane.task, lane.repoDir), id: "lane-bare" },
      { ...lane, ...pipelineIdentity("lane-capture", lane.task, lane.repoDir), id: "lane-capture" }]);
    const bare = statePath("evidence", "lane-bare", "git-data");
    const capture = statePath("evidence", "lane-capture", "capture");
    fs.mkdirSync(path.dirname(bare), { recursive: true }); fs.mkdirSync(capture, { recursive: true });
    expect(spawnSync("git", ["init", "--bare", bare], { encoding: "utf8" }).status).toBe(0);
    const object = spawnSync("git", [`--git-dir=${bare}`, "hash-object", "-w", "--stdin"], { input: "retained object", encoding: "utf8" });
    expect(object.status).toBe(0); expect(fs.existsSync(path.join(bare, "objects", object.stdout.trim().slice(0, 2), object.stdout.trim().slice(2)))).toBeTrue();
    fs.writeFileSync(path.join(capture, "screen.txt"), "old capture");
    const aged = new Date(now - 8 * 86400_000);
    for (const directory of [bare, capture]) fs.utimesSync(directory, aged, aged);
    fs.utimesSync(path.join(capture, "screen.txt"), aged, aged);
    createCleanerJournal(id); writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now, project: "fixture", mode: "on", episode: null, before: [] });
    const reports = [];
    for (let i = 0; i < 4; i++) reports.push(await runCleanerSweep({ id, class: "evidence" }, { scan: () => ({ ownNamespace: "fixture", processes: [] }),
      containerReferences: async () => true, now: () => now + i * 1000 }));
    expect(reports.reduce((total, report) => total + report.errors, 0), JSON.stringify(reports.flatMap(report => report.kept))).toBe(0);
    expect(fs.existsSync(path.join(bare, "objects", object.stdout.trim().slice(0, 2), object.stdout.trim().slice(2)))).toBeTrue();
    expect(fs.existsSync(capture)).toBeFalse();
    expect(reports.flatMap(report => report.kept)).toContainEqual(expect.objectContaining({ path: bare, reason: expect.stringContaining("git-data") }));
    const journal = fs.readFileSync(cleanerJournalFile(id), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(journal.filter(row => row.path === capture).map(row => row.phase)).toEqual(["intent", "removed"]);
    expect(journal.some(row => row.path === bare)).toBeFalse();
  } finally {
    closeAgentRegistryForTests();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform !== "linux")("an unreadable owner holds the items it may hold and the slice goes on to every later root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-owners-"));
  const saved = { state: process.env.LLV_STATE_DIR, port: process.env.PORT, cleaner: process.env.LLV_CLEANER };
  process.env.LLV_STATE_DIR = path.join(root, "state"); delete process.env.PORT; delete process.env.LLV_CLEANER;
  const now = Date.UTC(2031, 10, 23), closed = new Date(now - 5 * 3600_000).toISOString();
  const id = createHash("sha256").update("cleaner owners fixture").digest("hex").slice(0, 36);
  const measure = spyOn(attemptTempFilesystem, "measureAttemptAllocation");
  try {
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const lane = finishedLane(repo, closed);
    lane.runs = [{ stageId: "build", attempts: [{
      n: 1, state: "passed", launchId: "fixture-launch", effectiveRole: lane.stages[0]!.effectiveRole,
      conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: closed, completedAt: closed,
      input: null, activatedBy: null, output: null, verdict: null, error: null,
    }] }];
    savePipelines([lane]);
    const directories = ["root01", "root02", "root03"].map(name => statePath("scratch", `llv-stage-${name}`));
    const store = new AttemptTempStore();
    try {
      for (const directory of directories) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(directory, "payload"), "preserve");
        store.register({ directory, pipelineId: lane.id, launchId: "fixture-launch", retainUntilClose: false, createdAt: now - 86400_000 });
      }
    } finally { store.close(); }
    createCleanerJournal(id);
    writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now, project: lane.project, mode: "on", episode: null, before: [] });
    const unreadable = () => { throw new ProcessOwnersUnreadable("process reference inventory contains unreadable owners"); };
    let containers = 0;
    const ports = (scan: NonNullable<Parameters<typeof runCleanerSweep>[1]>["scan"]) =>
      ({ scan, now: () => now, containerReferences: async () => { containers++; return true; } });
    const hold = expect.objectContaining({ reason: expect.stringContaining(OWNERS_UNREADABLE_HOLD) });
    for (const request of [{ id, class: "owners" }, { id, class: "attempt-temp", after: "" }, { id, class: "evidence" }] as const) {
      const result = await runCleanerSweep(request, ports(unreadable));
      // The pass goes on: an unreadable owner holds its items and ends nothing.
      expect(result.ownersUnreadable).toBeUndefined();
      // The evidence class has no candidate here, so it never asks.
      if (request.class !== "evidence") expect(result.kept).toContainEqual(hold);
    }
    expect(containers).toBe(0);
    expect(fs.readFileSync(cleanerJournalFile(id), "utf8")).not.toContain("removed");
    // Readable at the start, unreadable at the first root's proof: every root
    // is still asked about, each with a fresh inventory, and each is held.
    const readable = { ownNamespace: "fixture", processes: [] };
    let asked = 0;
    const result = await runCleanerSweep({ id, class: "attempt-temp", after: "" },
      ports(roots => roots.length > 1 ? (asked++, unreadable()) : readable));
    expect(result.ownersUnreadable).toBeUndefined();
    expect(result.kept).toContainEqual(hold);
    expect(asked).toBeGreaterThanOrEqual(directories.length);
    for (const directory of directories) expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("preserve");
    expect(await runCleanerSweep({ id, class: "owners" }, ports(() => readable))).toEqual({ kept: [], errors: 0, next: null, more: false });
  } finally {
    measure.mockRestore();
    closeAgentRegistryForTests();
    for (const [key, value] of Object.entries({ LLV_STATE_DIR: saved.state, PORT: saved.port, LLV_CLEANER: saved.cleaner })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(process.platform !== "linux")("scratch removes verified published clones and holds local work, late edits and task links", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-copy-"));
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const now = Date.UTC(2031, 10, 23), closed = new Date(now - 8 * 86400_000).toISOString();
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture", ...args],
      { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: closed, GIT_COMMITTER_DATE: closed } });
    expect(result.status, result.stderr).toBe(0);
  };
  try {
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    fs.writeFileSync(path.join(repo, "source"), "published");
    git(repo, "add", "source");
    git(repo, "commit", "-qm", "Published fixture");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    const lane = finishedLane(repo, closed);
    lane.runs = [{ stageId: "build", attempts: [{
      n: 1, state: "passed", launchId: "fixture-launch", effectiveRole: lane.stages[0]!.effectiveRole,
      conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: closed, completedAt: closed,
      input: null, activatedBy: null, output: null, verdict: null, error: null,
    }] }];
    savePipelines([lane]);
    const dirs = ["cleanc", "dirtyc", "localc", "taskcc", "editcc", "swapcc", "danglc"].map(key => statePath("scratch", "llv-stage-" + key));
    const store = new AttemptTempStore();
    try {
      for (const directory of dirs) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        store.register({ directory, pipelineId: lane.id, launchId: "fixture-launch", retainUntilClose: false, createdAt: now - 9 * 86400_000 });
        git(directory, "clone", "-q", "--no-local", repo, "copy");
      }
    } finally { store.close(); }
    const edit = (index: number) => fs.writeFileSync(path.join(dirs[index]!, "copy/source"), "unsaved");
    edit(1);
    git(path.join(dirs[1]!, "copy"), "update-index", "--assume-unchanged", "source");
    for (const index of [2, 6]) {
      edit(index);
      const copy = path.join(dirs[index]!, "copy");
      git(copy, "commit", "-qam", "Local change");
      if (index === 6) git(copy, "reset", "--hard", "HEAD~1");
    }
    const id = createHash("sha256").update("published scratch").digest("hex").slice(0, 36);
    createCleanerJournal(id);
    writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now, project: lane.project, mode: "on", episode: null, before: [] });
    const changed = new Set<number>();
    const result = await runCleanerSweep({ id, class: "attempt-temp", after: "" }, {
      now: () => now, scan: () => ({ ownNamespace: "fixture", processes: [] }),
      containerReferences: async roots => {
        const index = dirs.indexOf(roots[0]!);
        if (changed.has(index)) return true;
        changed.add(index);
        if (index === 3) {
          const task = createTask([], { project: "fixture", text: "Open", placement: "unplaced", details: dirs[3] + "/copy/source" },
            [], { id: () => "open-task", now: () => closed });
          if (!task.ok) throw new Error(task.error);
          saveTasks(task.tasks, statePath("tasks.json"));
        }
        if (index === 4) edit(index);
        if (index === 5) {
          fs.renameSync(dirs[index]!, dirs[index] + ".saved");
          fs.mkdirSync(dirs[index]!);
        }
        return true;
      },
    });
    expect(result.removed, JSON.stringify(result.kept)).toBe(1);
    expect(fs.existsSync(dirs[0]!)).toBeFalse();
    for (const directory of dirs.slice(1)) expect(fs.existsSync(directory)).toBeTrue();
    expect([...changed].sort()).toEqual([0, 3, 4, 5]);
    expect(result.kept.find(row => row.path === dirs[1])?.reason).toContain("unsaved");
    for (const index of [2, 6]) expect(result.kept.find(row => row.path === dirs[index])?.reason).toContain("unpublished");
  } finally {
    closeAgentRegistryForTests();
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("size and age ranks share a frozen scratch cursor across worker restart and remeasurement", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-priority-"));
  const file = path.join(root, "attempt-temp.sqlite");
  const names = Array.from({ length: 24 }, (_, i) => path.join(root, "llv-stage-" + String(i).padStart(6, "0")));
  const store = new AttemptTempStore(file);
  try {
    names.forEach((directory, i) => {
      fs.mkdirSync(directory);
      store.register({ directory, pipelineId: null, launchId: "fixture", retainUntilClose: false, createdAt: i + 1 });
      store.measure(directory, i < 8 ? 4096 : 1000000);
    });
    const first = store.cleanerRoots("");
    expect(first.slice(0, 4).map(row => row.directory)).toEqual([names[8], names[9], names[10], names[0]]);
    store.measure(names[23]!, 2000000);
    store.measure(names[8]!, 0);
    const child = spawnSync(process.execPath, ["-e", `
      import { AttemptTempStore } from "./src/lib/runtime/attemptTempRetention";
      const store = new AttemptTempStore(process.argv[1]);
      try { console.log(JSON.stringify(store.cleanerRoots(process.argv[2]).map(row => row.directory))); }
      finally { store.close(); }`, file, "rank:" + String(first.at(-1)!.seq).padStart(16, "0")], { encoding: "utf8" });
    expect(child.status, child.stderr).toBe(0);
    expect([...first.map(row => row.directory), ...JSON.parse(child.stdout)].sort()).toEqual(names);
    expect(store.cleanerRoots("")[0]!.directory).toBe(names[23]!);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
