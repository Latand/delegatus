/**
 * Stuck-lane triage over real Git repositories: what is closed by itself, with
 * what evidence, and everything that stays for the seat. The close and the
 * stored record are fakes except in the last case, which drives the engine's own
 * close on a stored lane.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildPipeline, findPipelineRecord, savePipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

import { sandbox, NOW, PROJECT } from "./testFixture";
import { STUCK_LANE_STALE_AFTER_MS, triageStuckLanes, type StuckLaneTriagePorts } from "./triage";
import type { MaintenanceTriage } from "./types";

const DAY = 24 * 60 * 60_000;
const iso = (at: number) => new Date(at).toISOString();
let held: ReturnType<typeof sandbox>;
let root: string;
beforeEach(() => { held = sandbox(); root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-triage-repo-")); });
afterEach(() => { held.restore(); fs.rmSync(root, { recursive: true, force: true }); });

/** A repository with a `main` branch; every commit is dated `daysAgo` days before NOW. */
function repository() {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (args: string[], cwd = repo, daysAgo = 20) => {
    const date = new Date(NOW - daysAgo * DAY).toISOString();
    return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@invalid",
      GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@invalid", GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
  };
  const commit = (message: string, files: Record<string, string>, cwd = repo, daysAgo = 20) => {
    for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(cwd, file), body);
    git(["add", "-A"], cwd, daysAgo);
    git(["commit", "-q", "-m", message], cwd, daysAgo);
    return git(["rev-parse", "HEAD"], cwd);
  };
  git(["init", "-q", "-b", "main"]);
  const base = commit("base", { "base.txt": "one\n" }, repo, 40);
  /** A lane branch with its own commits, checked out in its own worktree. */
  const branch = (name: string, files: Record<string, string> | null, daysAgo = 20, at: { branch: string; worktreeDir: string } = { branch: name, worktreeDir: path.join(root, "worktrees", name) }) => {
    git(["worktree", "add", "-q", "-b", at.branch, at.worktreeDir, base]);
    const head = files ? commit(`${name} work`, files, at.worktreeDir, daysAgo) : base;
    return { name, branch: at.branch, worktree: at.worktreeDir, head };
  };
  /** The lane's change landing on main as one new commit, as a squash merge does. */
  const squash = (name: string) => { git(["merge", "--squash", "--quiet", name]); git(["commit", "-q", "-m", `${name} (#1)`], repo, 10); };
  return { repo, base, git, commit, branch, squash };
}

type Work = { name: string; branch?: string; worktree: string; head: string };
function lane(repo: { repo: string; base: string }, work: Work, over: Partial<Pipeline> = {}, stoppedDaysAgo = 2): Pipeline {
  const at = iso(NOW - stoppedDaysAgo * DAY);
  return {
    ...buildPipeline({ id: `pipeline_${work.name}`, project: PROJECT, task: `lane ${work.name}`, repoDir: repo.repo, stages: [], srcPath: null, srcConversationId: null, now: at }),
    branch: work.branch ?? work.name, worktreeDir: work.worktree, baseBranch: "main", baseRef: repo.base, lastPassedCommit: work.head,
    state: "needs_decision", stateDetail: "a stage asked a question", cursor: null, ...over,
  };
}

function ports(lanes: Pipeline[], over: Partial<StuckLaneTriagePorts> & { tasks?: BoardTask[]; live?: (id: string) => boolean | "unreadable" } = {}) {
  const closed: string[] = [], notes: Array<[string, string]> = [], saved: MaintenanceTriage[] = [];
  const stored = new Map(lanes.map(row => [row.id, row]));
  const value: StuckLaneTriagePorts = {
    sources: {
      now: () => NOW,
      pipelines: () => [...stored.values()],
      tasks: () => over.tasks ?? [],
      liveness: async request => {
        const state = over.live?.(request.conversationId!);
        if (state === "unreadable") throw new Error("liveness unavailable");
        return state ? [{ conversationId: request.conversationId, lifecycle: "running", turnState: "busy" }] as never : [];
      },
    },
    record: async id => { const pipeline = stored.get(id); return pipeline ? { pipeline, revision: JSON.stringify(pipeline) } : null; },
    closeLane: async id => { closed.push(id); stored.set(id, { ...stored.get(id)!, state: "closed", closedAt: iso(NOW) }); return { ok: true }; },
    noteTask: (taskId, line) => notes.push([taskId, line]),
    save: triage => saved.push(triage),
    ...over,
  };
  return { value, closed, notes, saved, stored, last: () => saved.at(-1)! };
}
const reasonFor = (triage: MaintenanceTriage, id: string) => triage.seat.find(row => row.pipelineId === `pipeline_${id}`)?.reason;

test("a lane whose work landed by squash or merge is closed with evidence, and one whose work did not stays for the seat", async () => {
  const repo = repository();
  const squashed = repo.branch("squashed", { "feature.txt": "feature\n", "base.txt": "one\ntwo\n" });
  const merged = repo.branch("merged", { "merged.txt": "merged\n" });
  const open = repo.branch("open", { "open.txt": "open\n" });
  const partial = repo.branch("partial", { "first.txt": "first\n" });
  const empty = repo.branch("empty", null);
  const reverted = repo.branch("reverted", { "undone.txt": "undone\n" });
  repo.squash("squashed");
  /* Main keeps moving over the squashed path; the lane's blob stays in history. */
  repo.commit("later edit", { "feature.txt": "feature, edited\n" }, repo.repo, 5);
  repo.git(["merge", "-q", "--no-ff", "-m", "merge", "merged"], repo.repo, 8);
  repo.squash("partial");
  repo.commit("second thoughts", { "second.txt": "second\n" }, partial.worktree);
  repo.squash("reverted");
  repo.git(["revert", "--no-edit", "HEAD"], repo.repo, 4);
  const task = { id: "aabbccdd", project: PROJECT, text: "Ship it", status: "assigned" } as BoardTask;
  const rows = [lane(repo, squashed, { taskIds: [task.id] }), lane(repo, merged), lane(repo, open), lane(repo, partial), lane(repo, empty), lane(repo, reverted)];
  const h = ports(rows, { tasks: [task] });
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed.sort()).toEqual(["pipeline_merged", "pipeline_squashed"]);
  expect(triage.closed.map(row => row.rule)).toEqual(["on-main", "on-main"]);
  expect(triage.closed.find(row => row.pipelineId === "pipeline_squashed")!.evidence).toContain(squashed.head.slice(0, 8));
  expect(h.notes).toEqual([[task.id, expect.stringContaining("pipeline_squashed")]]);
  expect(triage.seat.map(row => row.pipelineId).sort()).toEqual(["pipeline_empty", "pipeline_open", "pipeline_partial", "pipeline_reverted"]);
  expect(triage.done).toBe(true);
  /* Closing deletes neither a branch nor a worktree. */
  expect(repo.git(["rev-parse", "--verify", "squashed"])).toBe(squashed.head);
  expect(fs.existsSync(squashed.worktree)).toBe(true);
});

test("a stale lane is closed after the documented bound, and a younger or recently moved one is not", async () => {
  const repo = repository();
  const stale = repo.branch("stale", { "a.txt": "a\n" }, 30);
  const young = repo.branch("young", { "b.txt": "b\n" }, 30);
  const moving = repo.branch("moving", { "c.txt": "c\n" }, 3);
  const fresh = repo.branch("fresh", { "d.txt": "d\n" }, 30);
  const bare = { name: "bare", worktree: path.join(root, "absent-worktree"), head: "" };
  const staleDays = STUCK_LANE_STALE_AFTER_MS / DAY + 1;
  const h = ports([
    lane(repo, stale, {}, staleDays), lane(repo, young, {}, staleDays - 2), lane(repo, moving, {}, staleDays),
    /* Stopped an hour ago: not stuck, so neither closed nor listed. */
    lane(repo, fresh, { createdAt: iso(NOW - 60 * 60_000) }),
    /* Never provisioned: nothing on disk, nothing to lose. */
    lane({ repo: path.join(root, "absent"), base: "" }, bare, {}, staleDays),
  ]);
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed.sort()).toEqual(["pipeline_bare", "pipeline_stale"]);
  const evidence = triage.closed.find(row => row.pipelineId === "pipeline_stale")!;
  expect(evidence.rule).toBe("stale");
  expect(evidence.evidence).toContain("not on the base branch");
  expect(triage.seat.map(row => row.pipelineId)).toEqual(["pipeline_moving", "pipeline_young"]);
  expect(repo.git(["rev-parse", "--verify", "stale"])).toBe(stale.head);
});

test("nothing with live, held or unreadable work is closed, and each goes to the seat with what holds it", async () => {
  const repo = repository();
  const names = ["dirty", "operator", "waiting", "working", "blind", "held", "publishing", "retry"] as const;
  const work = Object.fromEntries(names.map(name => {
    const entry = repo.branch(name, { [`${name}.txt`]: `${name}\n` }, 40);
    repo.squash(name);
    return [name, entry];
  })) as Record<(typeof names)[number], ReturnType<typeof repo.branch>>;
  fs.writeFileSync(path.join(work.dirty.worktree, "scratch.txt"), "not committed\n");
  const attempt = (conversationId: string) => ({ runs: [{ stageId: "build", attempts: [{ n: 1, state: "needs_decision", conversationId,
    startedAt: iso(NOW - 40 * DAY), completedAt: iso(NOW - 40 * DAY) }] }] }) as unknown as Partial<Pipeline>;
  const holder = { id: "aabbccee", project: PROJECT, text: "Wait", status: "blocked", hold: { kind: "operator", note: "Provide access", since: iso(NOW), by: "agent" } } as BoardTask;
  const old = 40;
  const h = ports([
    lane(repo, work.dirty, {}, old),
    lane(repo, work.operator, { state: "paused", pausedState: "running", pausedAt: iso(NOW - old * DAY), pause: { reason: "my call", actor: { kind: "operator" } } }, old),
    lane(repo, work.waiting, { state: "paused", pausedState: "running", pausedAt: iso(NOW - old * DAY),
      pause: { reason: "next window", resumeCondition: { kind: "date", at: iso(NOW + DAY) }, actor: { kind: "agent", role: "orchestrator", conversationId: "conversation_seat" } } }, old),
    lane(repo, work.working, attempt("conversation_working"), old),
    lane(repo, work.blind, attempt("conversation_blind"), old),
    lane(repo, work.held, { taskIds: [holder.id] }, old),
    lane(repo, work.publishing, { delivery: { operation: { state: "running" } } as unknown as Pipeline["delivery"] }, old),
    lane(repo, work.retry, { runs: [{ stageId: "build", attempts: [{ n: 1, state: "needs_decision", completedAt: iso(NOW - old * DAY),
      publicationRetry: { sha: "a".repeat(40), operationId: "op", failures: 1, retryAt: iso(NOW + 60_000) } }] }] as unknown as Pipeline["runs"] }, old),
  ], { tasks: [holder], live: id => id === "conversation_working" ? true : id === "conversation_blind" ? "unreadable" : false });
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed).toEqual([]);
  expect(triage.seat).toHaveLength(names.length);
  expect(reasonFor(triage, "dirty")).toContain("uncommitted");
  expect(reasonFor(triage, "operator")).toContain("operator");
  expect(reasonFor(triage, "waiting")).toContain("resume condition");
  expect(reasonFor(triage, "working")).toContain("still working");
  expect(reasonFor(triage, "blind")).toContain("could not be read");
  expect(reasonFor(triage, "held")).toContain("operator");
  expect(reasonFor(triage, "publishing")).toContain("publication");
  expect(reasonFor(triage, "retry")).toContain("retry");
});

test("the records an attempt keeps after its work settled hold nothing back", async () => {
  const repo = repository();
  const names = ["activated", "waited", "superseded"] as const;
  const work = Object.fromEntries(names.map(name => {
    const entry = repo.branch(name, { [`${name}.txt`]: `${name}\n` });
    repo.squash(name);
    return [name, entry];
  })) as Record<(typeof names)[number], ReturnType<typeof repo.branch>>;
  const past = iso(NOW - 2 * DAY);
  const runs = (...attempts: object[]) => ({ runs: [{ stageId: "build", attempts: attempts.map((attempt, index) => ({ n: index + 1, state: "needs_decision", completedAt: past, ...attempt })) }] }) as unknown as Partial<Pipeline>;
  const retry = { publicationRetry: { sha: "a".repeat(40), operationId: "op", failures: 1, retryAt: past } };
  const h = ports([
    lane(repo, work.activated, runs({ activation: { phase: "settled" } })),
    lane(repo, work.waited, runs({ backgroundWait: { openedAt: past, since: past, until: iso(NOW - DAY), silentSince: null, tasks: [] } })),
    /* A later attempt superseded the one that had scheduled a retry. */
    lane(repo, work.superseded, runs(retry, {})),
  ]);
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed.sort()).toEqual(["pipeline_activated", "pipeline_superseded", "pipeline_waited"]);
  expect(triage.seat).toEqual([]);
});

test("a refused close is handed to the seat, and an interrupted run closes nothing twice", async () => {
  const repo = repository();
  const first = repo.branch("first", { "first.txt": "first\n" });
  const second = repo.branch("second", { "second.txt": "second\n" });
  repo.squash("first");
  repo.squash("second");
  const rows = [lane(repo, first, {}, 3), lane(repo, second, {}, 2)];
  const refusing = ports(rows, { closeLane: async () => ({ ok: false, error: "the lane changed after it was examined" }) });
  const refused = await triageStuckLanes(PROJECT, refusing.value);
  expect(refused.closed).toEqual([]);
  expect(reasonFor(refused, "first")).toContain("changed after it was examined");

  /* The process dies right after the first close, before recording it. */
  const h = ports(rows);
  const close = h.value.closeLane!;
  await expect(triageStuckLanes(PROJECT, { ...h.value, closeLane: async (id, revision) => {
    await close(id, revision);
    throw new Error("process stopped");
  } })).rejects.toThrow("process stopped");
  expect(h.closed).toEqual(["pipeline_first"]);
  const resumed = await triageStuckLanes(PROJECT, { ...h.value, resume: h.last() });
  expect(h.closed).toEqual(["pipeline_first", "pipeline_second"]);
  expect(resumed.closed.map(row => row.pipelineId)).toEqual(["pipeline_first", "pipeline_second"]);
  expect(resumed.done).toBe(true);
});

test("an exhausted time budget lists the unexamined lanes and the next run examines them first", async () => {
  const repo = repository();
  const work = repo.branch("later", { "later.txt": "later\n" });
  repo.squash("later");
  const h = ports([lane(repo, work)], { budgetMs: 0 });
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed).toEqual([]);
  expect(reasonFor(triage, "later")).toContain("not examined");
});

test("the engine's own close takes a stored lane at the revision that was examined and refuses one that moved", async () => {
  const repo = repository();
  /* A stored lane keeps the branch and worktree the engine would have named. */
  const stage = { id: "build", kind: "run" as const, prompt: "Build it", next: null,
    effectiveRole: { roleId: null, engine: "codex" as const, model: "gpt-5.6-sol", effort: "medium", access: "read-write" as const, promptScaffold: null } };
  const named = (name: string) => buildPipeline({ id: `pipeline_${name}`, project: PROJECT, task: `lane ${name}`, repoDir: repo.repo, stages: [stage], srcPath: null, srcConversationId: null, now: iso(NOW - 2 * DAY) });
  const landed = repo.branch("landed", { "landed.txt": "landed\n" }, 20, named("landed"));
  const moved = repo.branch("moved", { "moved.txt": "moved\n" }, 20, named("moved"));
  repo.squash(landed.branch);
  repo.squash(moved.branch);
  const stored = (work: typeof landed): Pipeline => lane(repo, work, { stages: [stage], runs: [{ stageId: "build", attempts: [] }] });
  savePipelines([stored(landed), stored(moved)]);
  const h = ports([stored(landed), stored(moved)], {
    sources: { now: () => NOW, pipelines: () => [findPipelineRecord("pipeline_landed")!, findPipelineRecord("pipeline_moved")!], tasks: () => [], liveness: async () => [] },
    /* The production reader and the engine's own close. */
    record: undefined, closeLane: undefined, noteTask: undefined,
  });
  /* The second lane moves between its examination and its close. */
  let examined = false;
  h.value.save = triage => {
    h.saved.push(triage);
    if (examined || !triage.closing.length) return;
    examined = true;
    const rows = [findPipelineRecord("pipeline_landed")!, { ...findPipelineRecord("pipeline_moved")!, stateDetail: "answered meanwhile" }];
    savePipelines(rows);
  };
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(triage.closed.map(row => row.pipelineId)).toEqual(["pipeline_landed"]);
  expect(findPipelineRecord("pipeline_landed")).toMatchObject({ state: "closed", branch: landed.branch });
  expect(findPipelineRecord("pipeline_moved")!.state).toBe("needs_decision");
  expect(reasonFor(triage, "moved")).toContain("changed after it was examined");
  expect(repo.git(["rev-parse", "--verify", landed.branch])).toBe(landed.head);
  expect(fs.existsSync(landed.worktree)).toBe(true);
});
