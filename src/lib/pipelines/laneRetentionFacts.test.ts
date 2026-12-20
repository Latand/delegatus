import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { SWEEP_RSS_CAP_BYTES } from "@/lib/maintenance/limits";
import { storageReferences } from "@/lib/maintenance/storageReferences";
import { establishedCheckout } from "@/lib/runtime/attemptTempProduction";
import { loadOpenTasksForRetention, loadTasksForList, saveTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { pipelineCorpus } from "./fixtures/corpus";
import { buildPipeline, laneRetentionFacts, laneRetentionFactsOf, loadPipelinesForList, savePipelines } from "./store";
import { pipelineActivitySettled, type Pipeline } from "./types";

/* The cleanup helper runs under a 768 MiB cap. On a production install with
   437 lanes and 8,935 board tasks, loading every lane whole cost 285 MiB and
   every task whole 480 MiB, so the temp sweep, the minute attempt-temp
   request and the temporary-data pass were killed within two seconds. These
   readers answer the same questions from what SQLite cuts out of each row. */

let state = "", previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-lane-facts-"));
  process.env.LLV_STATE_DIR = state;
});
afterEach(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(state, { recursive: true, force: true });
});

const at = "2026-12-18T00:00:00.000Z";
const role = { roleId: null, engine: "codex" as const, model: null, effort: null, access: "read-write" as const, promptScaffold: null };

function lane(id: string, change: (lane: Pipeline) => void = () => {}): Pipeline {
  const built = buildPipeline({ id, task: `Lane ${id}: keep ~/evidence/${id}`, project: "fixture", repoDir: `/fixture/repos/${id}`,
    stages: [{ id: "build", kind: "run", prompt: `Write to /fixture/out/${id}`, next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: at });
  change(built);
  return built;
}
const attempt = (fields: Record<string, unknown>) => ({ n: 1, state: "passed", effectiveRole: role, launchId: null, conversationId: null,
  sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: at, completedAt: at, input: "", activatedBy: null, output: "",
  verdict: { status: "pass" }, error: null, ...fields }) as unknown as Pipeline["runs"][number]["attempts"][number];

/** One lane per branch of the open-lane and established-checkout tests. */
function varied(): Pipeline[] {
  return [
    lane("running-launched", l => { l.state = "running"; l.runs = [{ stageId: "build", attempts: [attempt({ state: "running", launchId: "launch-1", completedAt: null, verdict: null })] }]; }),
    lane("running-historical", l => { l.state = "running"; l.runs = [{ stageId: "build", attempts: [attempt({ historical: true, launchId: "old-launch" })] }]; }),
    lane("running-retired", l => { l.state = "running"; l.runs = [{ stageId: "build", attempts: [attempt({ retiredLaunches: [{ launchId: "retired-1", conversationId: null, error: "send lost", retiredAt: at }] })] }]; }),
    lane("verified", l => { l.state = "provisioning"; l.checkoutVerified = true; l.cursor = null; }),
    lane("paused-passed", l => { l.state = "paused"; l.pausedState = "running"; l.lastPassedCommit = "a".repeat(40); }),
    lane("review-passed", l => { l.state = "needs_review"; l.lastPassedCommit = "b".repeat(40); }),
    lane("closed-tearing-down", l => { l.state = "closed"; l.cursor = null; l.closedAt = at;
      l.closeTeardown = { id: "close-1", phase: "pending", waitingForActivation: false, acknowledgeHosts: false, flow: null };
      l.closeReport = { status: "pending", pending: [], stopped: [], alreadyStopped: [], unconfirmed: [], acknowledged: [],
        reviewers: [], stillRunning: [], notes: [], worktree: null }; }),
    lane("completed-activation", l => { l.state = "completed"; l.cursor = null; l.closedAt = at; l.activationCloseRequested = true; }),
    lane("closed-settled", l => { l.state = "closed"; l.cursor = null; l.closedAt = at; }),
    lane("completed-settled", l => { l.state = "completed"; l.cursor = null; l.closedAt = at; }),
    lane("draft", l => { l.state = "draft"; }),
  ];
}
const byId = <T extends { id: string }>(rows: readonly T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));

test("the facts cut out in SQLite equal the facts of every fully loaded lane, and answer the open-lane and checkout tests the same", () => {
  savePipelines(varied());
  const full = byId(loadPipelinesForList());
  expect(byId(laneRetentionFacts())).toEqual(full.map(row => laneRetentionFactsOf(row)));
  expect(byId(laneRetentionFacts({ texts: true }))).toEqual(full.map(row => laneRetentionFactsOf(row, true)));
  const open = (row: Parameters<typeof pipelineActivitySettled>[0] & { state: string }) =>
    row.state !== "closed" && row.state !== "completed" || !pipelineActivitySettled(row);
  const facts = byId(laneRetentionFacts());
  expect(facts.filter(open).map(row => row.id)).toEqual(full.filter(open).map(row => row.id));
  expect(facts.filter(open).map(row => row.id)).toEqual(["closed-tearing-down", "completed-activation", "draft", "paused-passed",
    "review-passed", "running-historical", "running-launched", "running-retired", "verified"]);
  expect(facts.filter(establishedCheckout).map(row => row.id)).toEqual(["paused-passed", "review-passed", "running-launched", "running-retired", "verified"]);
  // A lane's brief still holds what it names when the helper reads facts.
  const references = storageReferences({ tasks: () => [], lanes: () => laneRetentionFacts({ texts: true }), home: "/fixture/home" });
  expect(references("/fixture/out/running-launched")).toBeTrue();
  expect(references("/fixture/out/closed-settled")).toBeFalse();
});

test("a lane row the full loader drops still names its directories, and a torn row refuses the read", () => {
  savePipelines([lane("readable", l => { l.state = "running"; }), lane("newer-vocabulary", l => { l.state = "running"; })]);
  const db = new Database(statePath("state.sqlite"));
  try {
    // A state this reader does not know: the full loader would leave the lane out.
    db.run("UPDATE state_rows SET value_json = json_set(value_json, '$.state', 'superseded-by-a-newer-reader') WHERE collection = 'pipelines' AND row_key = 'newer-vocabulary'");
    expect(byId(laneRetentionFacts()).map(row => [row.id, row.worktreeDir])).toEqual([
      ["newer-vocabulary", "/fixture/repos/newer-vocabulary-pipeline-newer-vocabulary"], ["readable", "/fixture/repos/readable-pipeline-readable"]]);
    db.run("UPDATE state_rows SET value_json = '{ torn' WHERE collection = 'pipelines' AND row_key = 'readable'");
    expect(() => laneRetentionFacts()).toThrow();
  } finally { db.close(); }
});

function boardTasks(total: number, open: number): BoardTask[] {
  const statuses = ["inbox", "assigned", "blocked"] as const;
  return Array.from({ length: total }, (_, index) => ({
    id: `task-${String(index).padStart(5, "0")}`, project: `project-${index % 7}`, text: `Work item ${index}`,
    details: `Context for ${index}: ~/evidence/item-${index}\n` + "Measured context line. ".repeat(220),
    status: index < open ? statuses[index % 3]! : "done", placement: "unplaced", board: "hidden", assignments: [],
    createdAt: new Date(Date.parse(at) - index * 60_000).toISOString(), updatedAt: new Date(Date.parse(at) - index * 60_000).toISOString(),
  })) as unknown as BoardTask[];
}

test("open tasks read for retention are exactly the open tasks of the full list, and a task write is seen at once", () => {
  // The default task file was fixed when the store loaded; name this test's.
  const file = statePath("tasks.json");
  saveTasks(boardTasks(60, 9), file);
  const open = loadOpenTasksForRetention(file);
  expect(open.map(task => task.id)).toEqual(loadTasksForList(file).filter(task => task.status !== "done").map(task => task.id));
  expect(open).toHaveLength(9);
  expect(loadOpenTasksForRetention(file)).toBe(open);
  const reopened = boardTasks(60, 9);
  reopened[30] = { ...reopened[30]!, status: "inbox" };
  saveTasks(reopened, file);
  expect(loadOpenTasksForRetention(file).map(task => task.id)).toContain("task-00030");
  expect(loadOpenTasksForRetention(file)).toHaveLength(10);
});

const measure = async (body: string) => {
  const script = path.join(statePath(), `measure-${Math.random().toString(36).slice(2)}.ts`);
  fs.writeFileSync(script, `import fs from "node:fs";
    const peak = () => Number(/^VmHWM:\\s+(\\d+) kB/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1] ?? 0) * 1024 || process.resourceUsage().maxRSS * 1024;
    const store = await import(${JSON.stringify(path.join(import.meta.dir, "store.ts"))});
    const tasks = await import(${JSON.stringify(path.join(import.meta.dir, "../tasks/store.ts"))});
    const { storageReferences } = await import(${JSON.stringify(path.join(import.meta.dir, "../maintenance/storageReferences.ts"))});
    const file = ${JSON.stringify(statePath("tasks.json"))};
    const before = peak();
    const answer = await (async () => { ${body} })();
    console.log(JSON.stringify({ before, after: peak(), answer }));`);
  const child = Bun.spawn([process.execPath, script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!) as { before: number; after: number; answer: unknown };
  return { grew: result.after - result.before, peak: result.after, answer: result.answer };
};

test("on an install the size of production the helper reads lanes and open tasks in a small fraction of its cap", async () => {
  // 437 lanes of production size (about 70 MB of rows, a quarter closed) and
  // 8,935 tasks of which 1,239 are open, written through the real writers.
  const lanes = pipelineCorpus(437, 3);
  savePipelines(lanes);
  saveTasks(boardTasks(8935, 1239), statePath("tasks.json"));
  const MiB = 1024 ** 2;
  // The full loads the helper used to run: the fixture is heavy enough to show them.
  const full = await measure(`return [store.loadPipelinesForList().length, tasks.loadTasksForList(file).filter(task => task.status !== "done").length];`);
  // The same answers as the helper reads them now.
  const facts = await measure(`return [store.laneRetentionFacts().length, store.laneRetentionFacts({ texts: true }).length,
    tasks.loadOpenTasksForRetention(file).length];`);
  // The storage pass's whole reference test, built on those reads.
  const storage = await measure(`return storageReferences({ tasks: () => tasks.loadOpenTasksForRetention(file),
    lanes: () => store.laneRetentionFacts({ texts: true }), home: "/fixture/home" })("/fixture/home/evidence/item-7");`);
  console.log(`retention reads, production-sized: full loads grew ${Math.round(full.grew / MiB)} MiB to ${Math.round(full.peak / MiB)} MiB; `
    + `facts and open tasks grew ${Math.round(facts.grew / MiB)} MiB to ${Math.round(facts.peak / MiB)} MiB; `
    + `the storage reference test peaked at ${Math.round(storage.peak / MiB)} MiB`);
  expect(full.answer).toEqual([437, 1239]);
  expect(facts.answer).toEqual([437, 437, 1239]);
  expect(storage.answer).toBeTrue();
  expect(full.grew).toBeGreaterThan(256 * MiB);
  expect(facts.grew).toBeLessThan(full.grew / 4);
  expect(facts.peak).toBeLessThan(SWEEP_RSS_CAP_BYTES / 4);
  expect(storage.peak).toBeLessThan(SWEEP_RSS_CAP_BYTES / 2);
}, 240_000);
