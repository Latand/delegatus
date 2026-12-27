import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* The packaged server's own layout: the compiled worker, and beside it the
   copy of the worker's source that file tracing carries without the modules it
   imports. A checkout has both the source and its modules, so only a process
   started in this layout meets what a packed install meets. */
const repo = path.resolve(import.meta.dir, "../../..");
let root: string, worker: string, compiled: string;
beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "archive-worker-start-")));
  const build = await Bun.build({ entrypoints: [path.join(repo, "src/lib/archiveList.worker.ts")], target: "bun" });
  expect(build.success).toBe(true);
  compiled = await build.outputs[0]!.text();
}, 60_000);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

async function packaged(name: string, script: string) {
  const cwd = path.join(root, name);
  const state = path.join(cwd, "state");
  worker = path.join(cwd, ".next/server/archive-list-worker.js");
  fs.mkdirSync(path.dirname(worker), { recursive: true });
  fs.mkdirSync(path.join(cwd, "src/lib"), { recursive: true });
  fs.mkdirSync(state);
  fs.copyFileSync(path.join(repo, "src/lib/archiveList.worker.ts"), path.join(cwd, "src/lib/archiveList.worker.ts"));
  fs.writeFileSync(path.join(cwd, "good.js"), compiled);
  fs.copyFileSync(path.join(cwd, "good.js"), worker);
  const at = (file: string) => JSON.stringify(path.join(repo, "src", file));
  const child = Bun.spawn([process.execPath, "--eval", `
    import fs from "node:fs";
    const { archiveSettledPipelines, buildPipeline, savePipelines, loadArchivedPipelinesForListAsync, withPipelineStartupAdmission } = await import(${at("lib/pipelines/store.ts")});
    const lane = id => ({ ...buildPipeline({ id, task: id, taskIds: ["task-" + id], project: "fixture", repoDir: "/repo",
      stages: [{ id: "build", kind: "run", prompt: "Build", next: null,
        effectiveRole: { roleId: null, engine: "codex", model: "gpt-6.1-sol", effort: "high", access: "read-write", promptScaffold: null } }], srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z" }),
      state: "closed", cursor: null, closedAt: "2026-07-02T00:00:00.000Z" });
    const archive = async ids => { savePipelines(ids.map(lane)); await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z")); };
    const { loadTasksFile, saveTasksFile } = await import(${at("lib/tasks/store.ts")});
    const file = process.env.LLV_STATE_DIR + "/tasks.json";
    saveTasksFile({ tasks: [], recentCreates: [] }, file);
    const { cleanupFinishedWorkWithoutBlockingStartup: cleanup } = await import(${at("lib/viewerInstrumentation.ts")});
    const { GET } = await import(${at("app/api/files/route.ts")});
    const health = async () => { const response = await GET(new Request("http://127.0.0.1/api/files?view=storage-health")); return { status: response.status, ...await response.json() }; };
    const message = work => work.then(() => null, error => error.message);
    const logs = []; console.error = (...line) => { logs.push(line.join(" ")); };
    const worker = ${JSON.stringify(worker)};
    const result = await (async () => { ${script} })();
    process.stdout.write("RESULT" + JSON.stringify(result) + "\\n", () => process.exit(0));
  `], {
    cwd, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, LLV_STATE_DIR: state, LLV_HELPER_LEASE_ENTRY: path.join(repo, "bin/helper-lease.mjs") },
  });
  const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, error).toBe(0);
  return JSON.parse(output.split("\n").find(line => line.startsWith("RESULT"))!.slice("RESULT".length));
}

test("a packed server reads its archive through the compiled worker beside a traced source copy", async () => {
  const result = await packaged("compiled", `
    const empty = (await loadArchivedPipelinesForListAsync()).length;
    await archive(["one", "two"]);
    const ids = (await loadArchivedPipelinesForListAsync()).map(row => row.id);
    return { empty, ids, health: await health() };
  `);
  expect(result).toMatchObject({ empty: 0, ids: ["one", "two"], health: { status: 200, registryIssues: [] } });
  expect(result.health).not.toHaveProperty("archiveWorker");
}, 60_000);

test("a worker that exits early is logged and reported while startup continues, then recovers", async () => {
  const result = await packaged("broken", `
    await archive(["one"]);
    saveTasksFile({ tasks: [{ id: "task-one", project: "fixture", text: "Work", status: "assigned", placement: "unplaced", assignments: [],
      createdAt: "2026-07-01T00:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" }], recentCreates: [] }, file);
    const task = () => { const state = loadTasksFile(file); return [state.tasks[0].status, Object.keys(state.migrations ?? {})]; };
    fs.writeFileSync(worker, 'console.error("fixture worker cannot start"); process.exit(3);');
    const signal = new AbortController().signal;
    const list = await message(loadArchivedPipelinesForListAsync());
    await cleanup(signal, () => {});
    const held = task();
    const admitted = await withPipelineStartupAdmission(async available => available, "fixture", undefined, true);
    const down = await health(), again = await health();
    const lines = logs.splice(0);
    fs.copyFileSync("good.js", worker);
    const recovered = await health();
    await cleanup(signal, () => {});
    return { list, held, admitted, down, again, lines, recovered, cleaned: task(), after: logs };
  `);
  expect(result.list).toBe("archive worker failed: exited with 3: fixture worker cannot start");
  expect(result.held).toEqual(["assigned", []]);
  expect(result.admitted).toBe(false);
  expect(result.down).toMatchObject({ status: 200, state: "ok", registryIssues: null,
    archiveWorker: { detail: "exited with 3: fixture worker cannot start" } });
  expect(result.again.archiveWorker).toEqual(result.down.archiveWorker);
  expect(result.lines.filter((line: string) => line.startsWith("[pipelines archive]"))).toEqual([`[pipelines archive] ${result.list}`]);
  expect(result.lines.filter((line: string) => line.startsWith("[finished work]"))).toHaveLength(1);
  expect(result.recovered).toMatchObject({ status: 200, registryIssues: [] });
  expect(result.recovered).not.toHaveProperty("archiveWorker");
  expect(result.cleaned[0]).toBe("inbox");
  expect(result.cleaned[1]).toHaveLength(1);
  expect(result.after.filter((line: string) => line.startsWith("[finished work]"))).toEqual([]);
}, 60_000);

test("corrupt archive JSON refuses its readers without blaming the worker, and a retired release still stops", async () => {
  const result = await packaged("corrupt", `
    await archive(["one"]);
    const { Database } = await import("bun:sqlite");
    const db = new Database(process.env.LLV_STATE_DIR + "/state.sqlite");
    db.exec("UPDATE state_rows SET value_json='{broken' WHERE collection='pipelines_archive'"); db.close();
    const list = await message(loadArchivedPipelinesForListAsync());
    const { archiveWorkerFailure } = await import(${JSON.stringify(path.join(repo, "src/lib/pipelines/archiveReader.ts"))});
    const refusal = await message(health());
    await cleanup(new AbortController().signal, () => {});
    const retired = new AbortController(); retired.abort(new Error("release retired"));
    return { list, refusal, failure: archiveWorkerFailure(), logs, retired: await message(cleanup(retired.signal, () => {})) };
  `);
  expect(result.list).toBe("corrupt pipelines_archive SQLite row: one");
  expect(result.refusal).not.toBeNull();
  expect(result.failure).toBeNull();
  expect(result.logs.filter((line: string) => line.startsWith("[finished work]"))).toHaveLength(1);
  expect(result.retired).toBe("release retired");
}, 60_000);
