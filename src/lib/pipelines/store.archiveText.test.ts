import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Database } from "bun:sqlite";
import { cacheSizes } from "@/lib/cacheTelemetry";
import { doneCandidates } from "@/lib/done/candidates";
import { loadPipelineOwnershipForStartupAsync, pipelineRegistryHealth, archiveSettledPipelines, assertPipelineListsReadable, buildPipeline, findPipelineRecord, loadArchivedPipelinesForList, loadArchivedPipelinesForListAsync, savePipelines } from "./store";

const spec = (id: string) => `lane spec ${id} `.padEnd(12_000, "s");
const prompt = (id: string) => `stage prompt ${id} `.padEnd(6_000, "p");

function lane(id: string) {
  const pipeline = buildPipeline({ id, task: `Archived ${id}`, spec: spec(id), project: "fixture", repoDir: "/repo",
    stages: [{ id: "build", kind: "run", prompt: prompt(id), next: null,
      effectiveRole: { roleId: null, engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z" });
  pipeline.state = "closed"; pipeline.cursor = null; pipeline.closedAt = "2026-07-02T00:00:00.000Z";
  return pipeline;
}

const archiveCacheBytes = () => cacheSizes().caches.find(size => size.owner === "state/collectionReadCache" && size.name === "archive")!.bytes;

/** Archive `size` lanes in a fresh state directory and measure its list. */
async function measure(size: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-archive-text-"));
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = root;
  try {
    const ids = Array.from({ length: size }, (_, index) => `cold-${size}-${String(index).padStart(3, "0")}`);
    savePipelines(ids.map(lane));
    expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(size);
    const list = await loadArchivedPipelinesForListAsync();
    expect(list.map(pipeline => pipeline.id)).toEqual(ids);
    const perLane = archiveCacheBytes() / size;
    const parse = spyOn(JSON, "parse");
    const rowsParsed = () => parse.mock.calls.filter(([raw]) => typeof raw === "string" && raw.includes('"id":"cold-')).length;
    try {
      // What the seat, board-report and sweep readers ask of every archived lane.
      expect(loadArchivedPipelinesForList()).toBe(list);
      const closed = list.filter(pipeline => pipeline.project === "fixture" && !pipeline.hiddenAt && pipeline.state === "closed"
        && pipeline.closedAt && pipeline.repoDir === "/repo" && pipeline.stages[0]!.effectiveRole?.access === "read-write");
      expect(closed).toHaveLength(size);
      const scanRows = rowsParsed();
      const last = list.at(-1)!;
      expect(JSON.stringify(last)).not.toContain("prompt");
      expect(JSON.stringify(last)).not.toContain("spec");
      const record = findPipelineRecord(last.id)!;
      expect(record.stages[0]!.prompt).toBe(prompt(last.id));
      expect(record.spec).toBe(spec(last.id));
      const textRows = rowsParsed() - scanRows;
      return { perLane, scanRows, textRows };
    } finally { parse.mockRestore(); }
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the archive list holds no long text, and one lane's text is one row read at any archive size", async () => {
  const small = await measure(6);
  const large = await measure(24);
  for (const measured of [small, large]) {
    // A stored lane carries about 36 KiB of UTF-16 spec and prompt text.
    expect(measured.perLane).toBeLessThan(8 * 1024);
    expect(measured.scanRows).toBe(0);
    expect(measured.textRows).toBe(1);
  }
  expect(Math.abs(large.perLane - small.perLane)).toBeLessThan(64);
});

test("a rewrite invalidates synchronous admission and leaves the held projection intact", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-archive-rewrite-"));
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = root;
  try {
    savePipelines([lane("cold-held"), lane("cold-other")]);
    expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(2);
    const held = await loadArchivedPipelinesForListAsync();
    const again = lane("cold-held");
    again.closedAt = "2026-07-03T00:00:00.000Z";
    again.stages[0]!.prompt = prompt("rewritten");
    savePipelines([again]);
    expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(1);
    expect(() => loadArchivedPipelinesForList()).toThrow("snapshot changed");
    const parse = spyOn(JSON, "parse");
    let fresh;
    try {
      fresh = await loadArchivedPipelinesForListAsync();
      const decoded = parse.mock.calls.map(([raw]) => raw).filter(raw => typeof raw === "string" && raw.includes('"archiveFacts"'));
      expect(decoded).toHaveLength(1);
      expect(decoded[0]).toContain("cold-held");
    } finally { parse.mockRestore(); }
    expect(fresh.map(row => row.id)).toEqual(["cold-held", "cold-other"]);
    expect(fresh[0]!.closedAt).toBe(again.closedAt);
    expect(fresh[1]).toBe(held[1]);
    expect(held[0]!.closedAt).toBe("2026-07-02T00:00:00.000Z");
    expect(findPipelineRecord("cold-held")!.stages[0]!.prompt).toBe(prompt("rewritten"));
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the Done title stays with its snapshot across a rewrite", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-archive-done-"));
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = root;
  try {
    const task = `Deliver the archived work ${"t".repeat(700)}`;
    const finished = (title = task) => {
      const pipeline = buildPipeline({ id: "cold-done", task: title, project: "fixture", repoDir: "/repo",
        stages: [{ id: "build", kind: "run", prompt: "Build", next: null,
          effectiveRole: { roleId: null, engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: null } }],
        srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z" });
      pipeline.state = "completed"; pipeline.cursor = null; pipeline.closedAt = "2026-07-02T00:00:00.000Z";
      return pipeline;
    };
    savePipelines([finished()]);
    expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(1);
    const held = await loadArchivedPipelinesForListAsync();
    const again = finished("Changed");
    again.closedAt = "2026-07-03T00:00:00.000Z";
    savePipelines([again]);
    expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(1);
    expect(held[0]!.task.length).toBe(200);
    const project = (pipelineRecord?: (id: string) => ReturnType<typeof findPipelineRecord>) => doneCandidates({
      now: Date.parse("2026-07-04T00:00:00Z"), floor: Date.parse("2026-07-01T00:00:00Z"),
      forge: { schemaVersion: 1, repositories: {} }, pipelines: held, tasks: [], deployments: [], reports: [], limits: {},
      pipelineRepository: () => null, repositoryProject: () => null, ...(pipelineRecord ? { pipelineRecord } : {}),
    }).candidates;
    const [item] = project(findPipelineRecord);
    expect(item).toMatchObject({ key: "pipeline:cold-done:done", project: "fixture", at: "2026-07-02T00:00:00.000Z" });
    expect(item!.title.startsWith("Deliver the archived work")).toBe(true);
    expect(project()[0]!.title).toBe(item!.title);
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cold and warm archive races and malformed JSON cannot publish partial lists", async () => {
  const prior = process.env.LLV_STATE_DIR;
  const { closeIdleArchiveHelper } = await import("./archiveReader");
  const owner = process.env.LLV_STATE_OWNER;
  process.env.LLV_STATE_OWNER = "viewer";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-race-"));
  process.env.LLV_STATE_DIR = root;
  try {
    savePipelines([lane("first"), lane("second")]);
    await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"));
    const db = new Database(path.join(root, "state.sqlite"));
    try {
      const { GET } = await import("@/app/api/pipelines/route");
      const { NextRequest } = await import("next/server");
      const { boardLaneLocations } = await import("@/lib/orchestrator/boardReportRun");
      const page = () => GET(new NextRequest("http://127.0.0.1/api/pipelines?includeClosed=true&limit=5"));
      const original = db.query<{ value_json: string }, []>("SELECT value_json FROM state_rows WHERE collection='pipelines_archive' AND row_key='first'").get()!;
      const write = db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key='first'");
      for (const phase of ["cold", "warm"]) {
        if (phase === "warm") write.run(original.value_json);
        const pending = loadArchivedPipelinesForListAsync();
        const before = page();
        write.run(JSON.stringify({ ...JSON.parse(original.value_json), branch: `pipeline/${phase}-first`, task: phase }));
        expect(() => loadArchivedPipelinesForList()).toThrow();
        const joined = loadArchivedPipelinesForListAsync();
        const after = page();
        const [first, second, left, right] = await Promise.all([pending, joined, before, after]);
        expect(first).toBe(second);
        expect(first[0]!.task).toBe(phase);
        const board = (rows: typeof first | ReturnType<typeof lane>[]) => boardLaneLocations([], [], rows, () => true, dir => dir);
        expect(board(first)).toEqual(board([findPipelineRecord("first")!, findPipelineRecord("second")!]));
        for (const response of [left, right]) {
          expect(response.status).toBe(200);
          expect((await response.json()).pipelines).toMatchObject([{ id: "first", task: phase }, { id: "second" }]);
        }
      }
      write.run(original.value_json);
      const list = await loadArchivedPipelinesForListAsync();
      expect(list).toHaveLength(2);
      const helpers = await import("@/lib/helperLease");
      const input = helpers.leasedHelperInput;
      const changeEachFill = spyOn(helpers, "leasedHelperInput").mockImplementation(child => {
        write.run(original.value_json);
        return input(child);
      });
      try {
        write.run(original.value_json);
        await expect(loadArchivedPipelinesForListAsync()).rejects.toThrow("snapshot changed");
        expect(changeEachFill).toHaveBeenCalledTimes(2);
        expect(() => loadArchivedPipelinesForList()).toThrow();
      } finally { changeEachFill.mockRestore(); }
      write.run("{}");
      expect((await loadArchivedPipelinesForListAsync()).map(lane => lane.id)).toEqual(["second"]);
      expect(() => assertPipelineListsReadable()).toThrow("cannot verify");
      write.run("{broken");
      await expect(loadArchivedPipelinesForListAsync()).rejects.toThrow();
      expect(() => loadArchivedPipelinesForList()).toThrow();
      write.run(original.value_json);
      const [repaired, joined] = await Promise.all([loadArchivedPipelinesForListAsync(), loadArchivedPipelinesForListAsync()]);
      expect(joined).toBe(repaired);
      expect(() => assertPipelineListsReadable()).not.toThrow();
      expect(repaired).toEqual(list);
      expect(repaired[1]).toBe(list[1]);
      db.exec("DELETE FROM state_rows WHERE collection='pipelines_archive' AND row_key='first'");
      expect(await loadArchivedPipelinesForListAsync()).toEqual([list[1]!]);
    } finally { db.close(); }
  } finally {
    await closeIdleArchiveHelper();
    if (owner === undefined) delete process.env.LLV_STATE_OWNER; else process.env.LLV_STATE_OWNER = owner;
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("Done, cleanup and board facts agree with complete generated records", async () => {
  const { finishedWorkIndex } = await import("@/lib/attention/finishedWork");
  const { boardLaneLocations } = await import("@/lib/orchestrator/boardReportRun");
  const prior = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-consumers-"));
  process.env.LLV_STATE_DIR = root;
  try {
    const rows = Array.from({ length: 12 }, (_, i) => {
      const row = lane(`fixture-${i}`);
      row.project = i % 2 ? "fixture" : "another";
      row.taskIds = [`task-${i}`];
      row.terminalReap = { rounds: 1, stopped: 1, settledAttempts: ["build:1"], lastAt: row.closedAt!, settledAt: row.closedAt };
      row.runs[0]!.attempts.push({ n: 1, state: i % 3 ? "passed" : "failed", effectiveRole: row.stages[0]!.effectiveRole,
        launchId: null, conversationId: `conversation_${i}`, agentPath: `artifact-${i}`, paneId: null, sessionId: null, flowId: null,
        startedAt: row.createdAt, completedAt: row.closedAt, input: spec(row.id), activatedBy: null, output: prompt(row.id), error: null, verdict: null });
      return row;
    });
    savePipelines(rows);
    expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(rows.length);
    const full = rows.map(row => findPipelineRecord(row.id)!);
    const compact = await loadArchivedPipelinesForListAsync();
    const tasks = rows.map((row): import("@/lib/tasks/types").BoardTask => ({ id: row.taskIds[0]!, project: row.project,
      status: "assigned", text: row.task, assignments: [], placement: "unplaced", createdAt: row.createdAt, updatedAt: row.createdAt }));
    const facts = (pipelines: readonly import("./archiveList").ListLane[]) => {
      const index = finishedWorkIndex(tasks, pipelines);
      const candidates = doneCandidates({ pipelines, tasks, now: Date.parse("2026-07-04T00:00:00Z"), floor: 0,
        forge: { schemaVersion: 1, repositories: {} }, deployments: [], reports: [], limits: {},
        pipelineRepository: () => null, repositoryProject: () => null }).candidates;
      return {
        candidates: candidates.map(item => ({ ...item, subject: item.subject?.pipeline?.id })),
        statuses: tasks.map(task => index.taskStatus(task)),
        references: pipelines.flatMap(row => row.runs.flatMap(run => run.attempts.map(a => [a.conversationId, a.agentPath]))),
        board: boardLaneLocations([], [], pipelines, key => key === "fixture", dir => dir),
      };
    };
    expect(facts(full).candidates).toHaveLength(8);
    expect(facts(compact)).toEqual(facts(full));
    expect(JSON.stringify(compact)).not.toContain("stage prompt");
    expect(JSON.stringify(compact)).not.toContain("lane spec");
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.each(["health", "ownership"])("cold %s and a new archive entry need no full server decodes", async first => {
  const prior = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-health-"));
  process.env.LLV_STATE_DIR = root;
  try {
    const { GET } = await import("@/app/api/files/route");
    const health = async () => {
      const response = await GET(new Request("http://127.0.0.1/api/files?view=storage-health"));
      expect(response.status).toBe(200);
      return (await response.json()).registryIssues;
    };
    savePipelines(["valid", "malformed", "future"].map(lane));
    const archive = () => archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"));
    await archive();
    const db = new Database(path.join(root, "state.sqlite"));
    try {
      const write = db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines_archive' AND row_key=?");
      write.run(JSON.stringify({ id: "malformed", spec: spec("malformed") }), "malformed");
      write.run(JSON.stringify({ ...lane("future"), state: "future" }), "future");
      const expected = pipelineRegistryHealth();
      expect(expected.map(issue => issue.reason).sort()).toEqual(["malformed", "unknown-but-preserved"]);
      for (const ids of [["valid"], ["valid", "added"]]) {
        if (ids.length > 1) { savePipelines([lane("added")]); expect(await archive()).toBe(1); }
        const parse = spyOn(JSON, "parse");
        try {
          if (first === "health") expect(await health()).toEqual(expected);
          expect(await loadPipelineOwnershipForStartupAsync()).toEqual(ids.map(id => ({ id, attempts: [], survivors: [] })));
          expect(await health()).toEqual(expected);
          expect(parse.mock.calls.filter(([raw]) => typeof raw === "string" && raw.includes("lane spec "))).toHaveLength(0);
        } finally { parse.mockRestore(); }
      }
    } finally { db.close(); }
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
