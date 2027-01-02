import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "issue-delivery-restart-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
// Each pass is a real process: the boundary, failure count and finality must
// come from durable records, with no surviving module cache or global slot.
const child = `
const { buildPipeline, assignPipelineDelivery, loadPipelines, savePipelines, withPipelineMutation, archiveSettledPipelines,
  hasLaterArchivedDeliveryOwner } = await import("./src/lib/pipelines/store");
const { creationIssueLinks, issueDeliverySince, sweepIssueDelivery } = await import("./src/lib/forge/issueDelivery");
const { loadTasksByIds, saveTasks } = await import("./src/lib/tasks/store");
const { finishBoardTask, sweepTaskFinishes } = await import("./src/lib/forge/autoMerge");
const { emptyRepositoryEntry, forgeViewOf } = await import("./src/lib/forge/cache");
const { ForgeAppWriteRefused } = await import("./src/lib/forge/appWrite");
const scenario = process.env.DELIVERY_CASE;
const at = "2026-11-01T12:00:00.000Z";
const pass = Number(process.env.DELIVERY_PASS);
const now = Date.parse(at) + pass * 600000 + (scenario.startsWith("archived-owner") && pass > 0 ? 4 * 86400_000 : 0);
const repo = "acme/widgets";
const data = { schemaVersion: 1, repositories: { [repo]: emptyRepositoryEntry() } };
data.repositories[repo].prs["9"] = { url: "https://github.com/acme/widgets/pull/9", headRefName: "pipeline/source", createdAt: at, state: scenario === "closed-batch-wait" ? "closed" : "merged", mergedAt: at, checkedAt: at, closes: [] };
const prOf = lane => ({ repository: repo, number: lane.delivery.target.pr });
if (!loadPipelines().length && process.env.DELIVERY_PASS === "0") {
  const taskOnly = scenario.startsWith("task-only");
  if (taskOnly) saveTasks([{ id: "outcome", project: "fixture", status: "assigned", text: "Widget outcome", placement: "unplaced",
    createdAt: at, updatedAt: at, assignments: [], workLinks: [{ repository: repo, number: 7, kind: "issue", addedAt: at, addedBy: "agent" }] }]);
  const lane = buildPipeline({ id: "source", task: taskOnly ? "Deliver widgets" : "Issue #7: Deliver widgets", taskIds: taskOnly ? ["outcome"] : [], project: "fixture", repoDir: "fixture", stages: [{ id: "build", kind: "run", prompt: "Build", next: null, onFail: null, effectiveRole: { roleId: null, engine: "claude", model: null, effort: null, access: "read-write", promptScaffold: null } }], srcPath: null, srcConversationId: null, now: at });
  lane.state = "completed"; lane.closedAt = at; lane.cursor = null;
  if (taskOnly) lane.finishesTaskIds = ["outcome"];
  assignPipelineDelivery(lane, { repository: "fixture", remote: "https://github.com/acme/widgets.git", branch: "refs/heads/pipeline/source", pr: 9 });
  lane.workLinks = creationIssueLinks(lane, { repository: repo, cache: forgeViewOf(data), lanes: [] });
  if (["noted", "reopened"].includes(scenario)) lane.workLinks[0].part = true;
  // What the sweep before this change left behind for a task-level close.
  if (scenario === "task-only-pending") lane.issueDelivery = [{ repository: repo, number: 7, pr: 9, mode: "close", state: "pending", failures: 1, reason: "github-unavailable", retryAt: at, at }];
  if (scenario === "legacy-other-base") lane.issueDelivery = [{ repository: repo, number: 7, pr: 9, mode: "close", state: "skipped", reason: "other-base", at }];
  if (scenario.startsWith("archived-owner")) {
    lane.closedAt = "2026-11-03T12:00:00.000Z";
    const settledOwner = (id, epoch, pr) => {
      const owner = buildPipeline({ id, task: lane.task, taskIds: [], project: lane.project, repoDir: lane.repoDir,
        stages: lane.stages, srcPath: null, srcConversationId: null, now: at });
      owner.state = "completed"; owner.closedAt = at; owner.cursor = null;
      owner.delivery = { ...lane.delivery, ownerId: id, epoch, active: false, target: { ...lane.delivery.target, pr },
        journal: [{ at, kind: "claim", ownerId: id, epoch, conversationId: null, reason: "target claimed" }] };
      return owner;
    };
    const successor = settledOwner("successor", 2, 9);
    successor.workLinks = [{ ...lane.workLinks[0], part: true }];
    if (process.env.ARCHIVE_BEFORE) successor.issueDelivery = [{ repository: repo, number: 7, pr: 9, mode: "part", state: "noted", at }];
    savePipelines([lane, successor, settledOwner("later", 3, 10)]);
  } else savePipelines([lane]);
}
const boundary = issueDeliverySince(Date.parse(at) - 1000);
const archivedBefore = process.env.ARCHIVE_BEFORE ? await archiveSettledPipelines(Number(process.env.ARCHIVE_BEFORE)) : null;
let state = ["already-closed", "reopened"].includes(scenario) ? "closed" : "open";
let calls = 0;
const writes = [];
const mutate = async (id, change) => withPipelineMutation(async (rows, persist) => {
  const lane = rows.find(p => p.id === id); if (!lane || !change(lane)) return false;
  await persist(); return true;
});
if (!process.env.ISSUE_DELIVERY_OFFLINE) await sweepIssueDelivery({
  now: () => now, since: () => issueDeliverySince(now), loadPipelines, loadTasks: loadTasksByIds,
  hasArchivedOwner: hasLaterArchivedDeliveryOwner,
  repositoryOf: () => repo, pullRequestOf: prOf, cache: () => ({ data, view: forgeViewOf(data) }), inspectTitle: async () => true,
  mutate,
  carriedLanding: async (_lane, _repository, _pr, _base, _head, hint) => {
    if (process.env.DELIVERY_PASS !== "0" && hint.commit !== "c".repeat(40)) throw new Error("Lost the durable batch hint");
    return process.env.DELIVERY_ARRIVED ? { state: "landed", batch: 10, mergedAt: at, commit: "c".repeat(40) }
      : { state: "waiting", batch: 10, commit: "c".repeat(40), after: "d".repeat(40) };
  },
  run: async args => {
    calls++;
    if (["pending", "exhausted"].includes(scenario)) throw new Error("offline");
    if (scenario === "closed-batch-wait" && args[1].endsWith("/pulls/10")) return JSON.stringify({ number: 10, state: process.env.DELIVERY_ARRIVED ? "closed" : "open", merged_at: process.env.DELIVERY_ARRIVED ? at : null,
      title: "Widget batch", head: { ref: "batch/widgets" }, base: { ref: "main", repo: { default_branch: "main" } } });
    if (scenario === "closed-batch-wait" && args[1].endsWith("/pulls/9")) return JSON.stringify({ state: "closed", merged_at: null, head: { sha: "a".repeat(40) }, base: { ref: "batch/widgets", repo: { default_branch: "main" } } });
    if (args[1].includes("/compare/")) return JSON.stringify({ base_commit: { sha: "c".repeat(40) }, merge_base_commit: { sha: (process.env.DELIVERY_ARRIVED ? "c" : "d").repeat(40) } });
    if (args[1].includes("/commits/") && args[1].endsWith("/pulls?per_page=100")) return "[]";
    if (args[1].includes("/pulls/")) return JSON.stringify({ merged_at: at, merge_commit_sha: "c".repeat(40), title: "Widget controls", base: { ref: scenario === "batch-wait" ? "batch/widgets" : scenario === "other-base" ? "release" : "main", repo: { default_branch: "main" } } });
    if (args[1] === "graphql") return JSON.stringify({ data: { repository: { issue: { timelineItems: { nodes: [{ closer: { number: 9, repository: { nameWithOwner: repo } } }] } } } } });
    if (args[1].includes("/comments?")) return "[]";
    return JSON.stringify({ state, state_reason: "completed", ...(scenario === "not-an-issue" ? { pull_request: {} } : {}) });
  },
  write: async (args, _repo, before) => {
    before?.();
    calls++;
    writes.push(args);
    if (scenario === "app-permission") throw new ForgeAppWriteRefused("grant unavailable");
    if (args.includes("state=closed")) state = "closed";
    if (args.includes("state=open")) state = "open";
    return "{}";
  },
});
// The task finish sweep reads the same lane and the same stored task.
if (scenario.startsWith("task-only")) await sweepTaskFinishes({ now: () => now, loadPipelines, mutate, pullRequestOf: prOf,
  setting: () => ({ enabled: true, changedAt: at, changedBy: "operator" }),
  cachedState: (repository, number) => forgeViewOf(data).repository(repository)?.pr(number)?.state ?? null, finishTask: finishBoardTask });
const board = loadTasksByIds(new Set(["outcome"]))[0];
const active = loadPipelines();
const stored = active.find(lane => lane.id === "source");
const before = stored?.issueDelivery;
const archived = process.env.ARCHIVE_NOW ? await archiveSettledPipelines(Number(process.env.ARCHIVE_NOW)) : null;
console.log(JSON.stringify({ receipt: before?.[0], links: stored?.workLinks, boundary, calls, archived, archivedBefore,
  activeIds: active.map(lane => lane.id), state, writes,
  task: board && { status: board.status, issues: board.workLinks.map(link => link.number) }, finishes: stored?.taskFinishes, waits: stored?.taskFinishWaits }));
`;
async function run(scenario: string, pass = 0, extra: Record<string, string> = {}) {
  const state = path.join(root, scenario);
  fs.mkdirSync(state, { recursive: true });
  const proc = Bun.spawn([process.execPath, "--eval", child], {
    cwd: process.cwd(), env: { ...process.env, LLV_STATE_DIR: state, DELIVERY_CASE: scenario, DELIVERY_PASS: String(pass), ...extra }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}
test.each([
  ["closed", "closed"], ["already-closed", "already-closed"], ["noted", "noted"], ["reopened", "reopened"],
  ["not-an-issue", "skipped"], ["app-permission", "refused"],
])("real %s writer output survives the pipeline reader and a process restart", async (scenario, state) => {
  const first = await run(scenario!);
  expect(first.receipt.state).toBe(state);
  const second = await run(scenario!, 1);
  expect(second.receipt).toEqual(first.receipt);
  expect(second.calls).toBe(0);
  expect(second.boundary).toBe(first.boundary);
  expect(second.links).toEqual(first.links);
});
test("durable retries survive restarts, obey backoff, and refuse on the third failure", async () => {
  const first = await run("exhausted");
  expect(first.receipt).toMatchObject({ state: "pending", failures: 1 });
  const early = await run("exhausted");
  expect(early.calls).toBe(0); expect(early.receipt).toEqual(first.receipt);
  const second = await run("exhausted", 1);
  expect(second.receipt).toMatchObject({ state: "pending", failures: 2 });
  const third = await run("exhausted", 2);
  expect(third.receipt).toMatchObject({ state: "refused", failures: 3, reason: "github-unavailable" });
  expect((await run("exhausted", 3)).calls).toBe(0);
});
test("unresolved own issue holds real archival, then expires after thirty days", async () => {
  const day = 86400_000; const at = Date.parse("2026-11-01T12:00:00.000Z");
  const held = await run("pending", 0, { ARCHIVE_NOW: String(at + 10 * day) });
  expect(held.archived).toBe(0);
  const expired = await run("pending", 1, { ARCHIVE_NOW: String(at + 31 * day) });
  expect(expired.archived).toBe(1);
});

const finishedOnce = { state: "open", writes: [], task: { status: "done", issues: [7] },
  finishes: [{ taskId: "outcome", at: "2026-11-01T12:00:00.000Z", outcome: "moved" }] };
test("a merged lane finishes its task while the issue that only sits on the task stays open", async () => {
  for (const pass of [0, 1]) {
    const result = await run("task-only", pass);
    expect(result).toMatchObject(finishedOnce);
    expect(result.waits).toBeUndefined();
    expect(result.receipt).toBeUndefined();
  }
});

test("a task's issue link holds no lane out of the archive", async () => {
  const day = 86400_000; const at = Date.parse("2026-11-01T12:00:00.000Z");
  const result = await run("task-only-archive", 0, { ARCHIVE_NOW: String(at + 10 * day) });
  expect(result.writes).toEqual([]);
  expect(result.archived).toBe(1);
});

test("a task-level close left pending before the change is dropped for good across restarts", async () => {
  const first = await run("task-only-pending");
  expect(first.receipt).toBeUndefined();
  expect(first).toMatchObject({ calls: 0, ...finishedOnce });
  expect(first.waits).toBeUndefined();
  const second = await run("task-only-pending", 1, { ARCHIVE_NOW: String(Date.parse("2026-11-11T12:00:00.000Z")) });
  expect(second).toMatchObject({ calls: 0, ...finishedOnce, archived: 1 });
});

test("an already archived successor fences the stale owner after restarting the sweep process", async () => {
  const archiveAt = String(Date.parse("2026-11-05T12:00:00.000Z"));
  const first = await run("archived-owner", 0, { ARCHIVE_BEFORE: archiveAt, ISSUE_DELIVERY_OFFLINE: "1" });
  expect(first.archivedBefore).toBe(2);
  expect(first.activeIds).toEqual(["source"]);
  expect(first.writes).toEqual([]);
  const next = await run("archived-owner", 1);
  expect(next.receipt).toMatchObject({ mode: "close", state: "skipped" });
  expect(next.state).toBe("open");
  expect(next.writes).toEqual([]);
  const repeat = await run("archived-owner", 2);
  expect(repeat.receipt).toEqual(next.receipt);
  expect(repeat.calls).toBe(0);
});

test("the earlier owner's skip survives real archival after the successor posts its partial note", async () => {
  const archiveAt = String(Date.parse("2026-11-05T12:00:00.000Z"));
  const first = await run("archived-owner-after-note", 0, { ARCHIVE_NOW: archiveAt });
  expect(first.writes).toEqual([["api", "repos/acme/widgets/issues/7/comments", "--method", "POST", "-f",
    "body=Part of this issue landed in #9: Widget controls"]]);
  expect(first.receipt).toMatchObject({ mode: "close", state: "skipped" });
  expect(first.archived).toBe(2);
  const next = await run("archived-owner-after-note", 1);
  expect(next.activeIds).toEqual(["source"]);
  expect(next.receipt).toEqual(first.receipt);
  expect(next.calls).toBe(0);
  expect(next.state).toBe("open");
});

test("a batch-branch wait survives real restarts without spending failure retries", async () => {
  const first = await run("batch-wait");
  expect(first.receipt).toMatchObject({ state: "pending", failures: 0 });
  expect((await run("batch-wait")).calls).toBe(0);
  const waiting = await run("batch-wait", 1);
  expect(waiting.receipt).toMatchObject({ state: "pending", failures: 0 });
  const landed = await run("batch-wait", 2, { DELIVERY_ARRIVED: "1" });
  expect(landed.receipt.state).toBe("closed");
  expect((await run("batch-wait", 3)).calls).toBe(0);
});

test("closed-PR commit hints and bounded receipt cursors survive real process restarts", async () => {
  const first = await run("closed-batch-wait");
  expect(first.receipt).toMatchObject({ state: "pending", failures: 0, batch: 10, batchCommit: "c".repeat(40), batchAfter: "d".repeat(40) });
  expect((await run("closed-batch-wait")).calls).toBe(0);
  const waiting = await run("closed-batch-wait", 1);
  expect(waiting.receipt).toMatchObject({ state: "pending", batchCommit: "c".repeat(40), batchAfter: "d".repeat(40) });
  const landed = await run("closed-batch-wait", 2, { DELIVERY_ARRIVED: "1" });
  expect(landed.receipt).toMatchObject({ state: "closed", batch: 10, batchCommit: "c".repeat(40) });
  expect(landed.receipt).not.toHaveProperty("batchAfter");
  expect((await run("closed-batch-wait", 3)).calls).toBe(0);
});

test("the real reader preserves a legacy other-base skip without replay", async () => {
  const first = await run("legacy-other-base");
  expect(first.receipt).toMatchObject({ state: "skipped", reason: "other-base" });
  const second = await run("legacy-other-base", 1);
  expect(second.receipt).toEqual(first.receipt); expect(second.calls).toBe(0);
});
