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

import { AgentRegistry } from "@/lib/agent/registry";
import { agentLivenessSnapshot, productionLivenessSources } from "@/lib/lifecycle/liveness";
import { describeTranscriptPath } from "@/lib/lifecycle/transcript";
import { buildPipeline, findPipelineRecord, savePipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

import { sandbox, NOW, PROJECT } from "./testFixture";
import { laneWorkStamp, STUCK_LANE_STALE_AFTER_MS, triageStuckLanes, type StuckLaneTriagePorts } from "./triage";
import type { MaintenanceTriage } from "./types";

const DAY = 24 * 60 * 60_000;
const iso = (at: number) => new Date(at).toISOString();
let held: ReturnType<typeof sandbox>;
let root: string;
beforeEach(() => { held = sandbox(); root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-triage-repo-")); });
afterEach(() => { held.restore(); fs.rmSync(root, { recursive: true, force: true }); });

/** A repository with a `main` branch; every commit is dated `daysAgo` days before NOW. */
function repository(files: Record<string, string> = {}) {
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
  const base = commit("base", { "base.txt": "one\n", ...files }, repo, 40);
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
const running = { lifecycle: "running", reason: "host_alive_turn_active", turnState: "busy" };
const exited = { lifecycle: "gone", reason: "host_gone_turn_settled", turnState: "idle" };
function lane(repo: { repo: string; base: string }, work: Work, over: Partial<Pipeline> = {}, stoppedDaysAgo = 2): Pipeline {
  const at = iso(NOW - stoppedDaysAgo * DAY);
  return {
    ...buildPipeline({ id: `pipeline_${work.name}`, project: PROJECT, task: `lane ${work.name}`, repoDir: repo.repo, stages: [], srcPath: null, srcConversationId: null, now: at }),
    branch: work.branch ?? work.name, worktreeDir: work.worktree, baseBranch: "main", baseRef: repo.base, lastPassedCommit: work.head,
    state: "needs_decision", stateDetail: "a stage asked a question", cursor: null, ...over,
  };
}

function ports(lanes: Pipeline[], over: Partial<StuckLaneTriagePorts> & { tasks?: BoardTask[]; live?: (id: string) => boolean | "unreadable" | "silent" } = {}) {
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
        if (state === "silent") return [];
        return [{ conversationId: request.conversationId, ...(state ? running : exited) }] as never;
      },
    },
    workStamp: () => "unchanged",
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

test("board maintenance requires a historical postimage before closing a replayed lane", async () => {
  const context = "unchanged context\n".repeat(8);
  const repo = repository({ "feature.txt": `before\n${context}` });
  const replayed = repo.branch("replayed", { "feature.txt": `after\n${context}` });
  repo.commit("main-only suffix", { "feature.txt": `before\n${context}main-only edit\n` }, repo.repo, 10);
  repo.git(["cherry-pick", replayed.head], repo.repo, 5);
  expect(repo.git(["rev-parse", "HEAD:feature.txt"])).not.toBe(repo.git(["rev-parse", `${replayed.head}:feature.txt`]));

  const h = ports([lane(repo, replayed)]);
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed).toEqual([]);
  expect(reasonFor(triage, "replayed")).toContain("its work is not proven on the base branch");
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
  expect(evidence.evidence).toContain("not proven on the base branch");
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
  await expect(triageStuckLanes(PROJECT, { ...h.value, closeLane: async (id, revision, admit) => {
    await close(id, revision, admit);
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

test("a published base branch is the only proof of delivery, and a local one proves it only where nothing is published to", async () => {
  const repo = repository();
  const work = repo.branch("unpublished", { "unpublished.txt": "unpublished\n" });
  const origin = path.join(root, "origin.git");
  repo.git(["init", "-q", "--bare", "-b", "main", origin]);
  repo.git(["remote", "add", "origin", origin]);
  repo.git(["push", "-q", "origin", "main"]);
  /* Only the local branch takes the lane's head; origin/main lacks the file. */
  repo.git(["merge", "-q", "--ff-only", "unpublished"]);
  const behind = ports([lane(repo, work)]);
  expect(reasonFor(await triageStuckLanes(PROJECT, behind.value), "unpublished")).toContain("not proven on the base branch");
  expect(behind.closed).toEqual([]);

  repo.git(["push", "-q", "origin", "main"]);
  const published = ports([lane(repo, work)]);
  const triage = await triageStuckLanes(PROJECT, published.value);
  expect(published.closed).toEqual(["pipeline_unpublished"]);
  expect(triage.closed[0]!.evidence).toContain("(origin/main)");

  /* A remote with no tracking ref here leaves delivery unproven. */
  repo.git(["update-ref", "-d", "refs/remotes/origin/main"]);
  const unfetched = ports([lane(repo, work)]);
  await triageStuckLanes(PROJECT, unfetched.value);
  expect(unfetched.closed).toEqual([]);

  /* So does a lane that delivers to a remote of its own. */
  repo.git(["remote", "remove", "origin"]);
  const elsewhere = ports([lane(repo, work, { delivery: { target: { remote: "https://example.invalid/fork.git" } } as unknown as Pipeline["delivery"] })]);
  await triageStuckLanes(PROJECT, elsewhere.value);
  expect(elsewhere.closed).toEqual([]);

  const local = ports([lane(repo, work)]);
  await triageStuckLanes(PROJECT, local.value);
  expect(local.closed).toEqual(["pipeline_unpublished"]);
});

test("work a revert took off the base branch is not on it, however the lane landed", async () => {
  const text = (first = "one", last = "nine") => `${[first, "two", "three", "four", "five", "six", "seven", "eight", last].join("\n")}\n`;
  const names = ["plain", "before", "after", "squashed", "kept"] as const;
  const repo = repository(Object.fromEntries(names.map(name => [`${name}.txt`, text()])));
  const work = Object.fromEntries(names.map(name => [name, repo.branch(name, { [`${name}.txt`]: text("one", `${name} change`) })])) as Record<(typeof names)[number], ReturnType<typeof repo.branch>>;
  const elsewhere = (name: string) => repo.commit(`${name} elsewhere`, { [`${name}.txt`]: text("another line", repo.git(["show", `main:${name}.txt`]).split("\n").at(-1)!) }, repo.repo, 6);
  const merge = (name: string) => { repo.git(["merge", "-q", "--no-ff", "-m", `merge ${name}`, name], repo.repo, 8); return repo.git(["rev-parse", "HEAD"]); };
  const revertMerge = (commit: string) => repo.git(["revert", "--no-edit", "-m", "1", commit], repo.repo, 4);
  revertMerge(merge("plain"));
  /* The same file moved on the base branch before the lane landed, or between its landing and the revert. */
  elsewhere("before");
  revertMerge(merge("before"));
  const merged = merge("after");
  elsewhere("after");
  revertMerge(merged);
  repo.squash("squashed");
  const squashed = repo.git(["rev-parse", "HEAD"]);
  elsewhere("squashed");
  repo.git(["revert", "--no-edit", squashed], repo.repo, 4);
  /* Landed and kept, with a later edit of the same file. */
  merge("kept");
  elsewhere("kept");

  const h = ports(names.map(name => lane(repo, work[name])));
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed).toEqual(["pipeline_kept"]);
  for (const name of names.filter(name => name !== "kept")) expect(reasonFor(triage, name)).toContain("not proven on the base branch");
  /* The proof leaves nothing in the lane's repository. */
  expect(repo.git(["log", "--all", "--format=%s"])).not.toContain("delivery proof");
});

test("every conversation of a lane is asked, the oldest included, and an unproven one keeps it open", async () => {
  const repo = repository();
  const names = ["crowded", "stale", "silent", "switched", "launching", "idle"] as const;
  const work = Object.fromEntries(names.map(name => {
    const entry = repo.branch(name, { [`${name}.txt`]: `${name}\n` }, 40);
    if (name !== "stale") repo.squash(name);
    return [name, entry];
  })) as Record<(typeof names)[number], ReturnType<typeof repo.branch>>;
  const attempts = (...rows: object[]) => ({ runs: [{ stageId: "build", attempts: rows.map((row, index) => ({ n: index + 1, state: "needs_decision",
    startedAt: iso(NOW - (40 - index) * DAY), completedAt: iso(NOW - (40 - index) * DAY), ...row })) }] }) as unknown as Partial<Pipeline>;
  const seven = (name: string) => attempts(...Array.from({ length: 7 }, (_, index) => ({ conversationId: `conversation_${name}_${index}` })));
  const asked: string[] = [];
  const h = ports([
    lane(repo, work.crowded, seven("crowded"), 30),
    lane(repo, work.stale, seven("stale"), 30),
    lane(repo, work.silent, attempts({ conversationId: "conversation_silent" }), 30),
    lane(repo, work.switched, attempts({ conversationId: "conversation_switched",
      runtimeSwitches: [{ from: { conversationId: "conversation_switched_source" }, phase: "failed" }] }), 30),
    lane(repo, work.launching, attempts({ conversationId: null, launchId: "launch_unanswered", completedAt: null }), 30),
    lane(repo, work.idle, seven("idle"), 30),
  ], { live: id => {
    asked.push(id);
    if (id === "conversation_silent") return "silent";
    /* Only the oldest conversation of each crowded lane still works. */
    return ["conversation_crowded_0", "conversation_stale_0", "conversation_switched_source"].includes(id);
  } });
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed).toEqual(["pipeline_idle"]);
  for (const name of ["crowded", "stale", "switched"]) expect(reasonFor(triage, name)).toContain("still working");
  expect(reasonFor(triage, "silent")).toContain("could not be confirmed");
  expect(reasonFor(triage, "launching")).toContain("cannot be checked");
  expect(new Set(asked.filter(id => id.startsWith("conversation_idle_"))).size).toBe(7);
});

test("the real activity reader proves a finished agent idle, and neither an open turn nor a missing transcript", async () => {
  const repo = repository();
  const registry = new AgentRegistry(path.join(held.dir, "fixture-agent-registry.json"));
  const record = (type: string, minutes: number) => JSON.stringify({ type: "event_msg", timestamp: iso(NOW - 3 * DAY + minutes * 60_000), payload: { type, turn_id: "turn" } });
  const transcripts = { finished: [record("task_started", 0), record("task_complete", 1)], open: [record("task_started", 0)], missing: null };
  const names = Object.keys(transcripts) as (keyof typeof transcripts)[];
  const rows = names.map(name => {
    const file = path.join(root, `${name}.jsonl`);
    if (transcripts[name]) fs.writeFileSync(file, `${transcripts[name]!.join("\n")}\n`);
    const conversationId = registry.ensureConversation("codex", file, "fixture").id;
    const work = repo.branch(name, { [`${name}.txt`]: `${name}\n` });
    repo.squash(name);
    return lane(repo, work, { runs: [{ stageId: "build", attempts: [{ n: 1, state: "needs_decision", conversationId, completedAt: iso(NOW - 2 * DAY) }] }] as unknown as Pipeline["runs"] });
  });
  const h = ports(rows);
  h.value.sources.liveness = async request => (await agentLivenessSnapshot(request, { ...productionLivenessSources(),
    describeTranscript: file => describeTranscriptPath(file, { roots: [["codex-sessions", root]], readOnly: true }),
    registrySnapshot: () => registry.readOnlySnapshot(),
    registrySnapshotForConversation: id => registry.targetedActivitySnapshot(id),
    pipelines: () => [], flows: undefined,
  })).conversations;
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(h.closed).toEqual(["pipeline_finished"]);
  expect(reasonFor(triage, "open")).toContain("still working");
  expect(reasonFor(triage, "missing")).toContain("could not be confirmed");
});

/** Lanes stored as the engine stores them, closed by the engine's own close. */
function storedLanes(repo: ReturnType<typeof repository>, names: readonly string[], conversationOf: (name: string) => string | null = () => null) {
  const role = { roleId: null, engine: "codex" as const, model: "gpt-5.6-sol", effort: "medium", access: "read-write" as const, promptScaffold: null };
  const stage = { id: "build", kind: "run" as const, prompt: "Build it", next: null, effectiveRole: role };
  const rows = names.map(name => {
    const planned = buildPipeline({ id: `pipeline_${name}`, project: PROJECT, task: `lane ${name}`, repoDir: repo.repo, stages: [stage], srcPath: null, srcConversationId: null, now: iso(NOW - 2 * DAY) });
    const work = repo.branch(name, { [`${name}.txt`]: `${name}\n` }, 20, planned);
    repo.squash(work.branch);
    const conversationId = conversationOf(name);
    const attempt = { n: 1, state: "needs_decision", effectiveRole: role, launchId: null, conversationId, sessionId: null, agentPath: null, paneId: null,
      flowId: null, input: null, activatedBy: null, output: null, verdict: null, error: null, startedAt: iso(NOW - 2 * DAY), completedAt: iso(NOW - 2 * DAY) };
    return lane(repo, work, { stages: [stage], runs: [{ stageId: "build", attempts: conversationId ? [attempt] : [] }] as unknown as Pipeline["runs"] });
  });
  savePipelines(rows);
  return { rows, production: {
    sources: { now: () => NOW, pipelines: () => rows.map(row => findPipelineRecord(row.id)!), tasks: () => [],
      liveness: async request => [{ conversationId: request.conversationId, ...exited }] as never },
    record: undefined, closeLane: undefined, noteTask: undefined,
  } satisfies Partial<StuckLaneTriagePorts> };
}

test("a worktree that gets dirty after the close was planned keeps its lane open", async () => {
  const repo = repository();
  const { rows, production } = storedLanes(repo, ["late"]);
  const h = ports(rows, production);
  h.value.save = triage => {
    h.saved.push(triage);
    if (triage.closing.length) fs.writeFileSync(path.join(rows[0]!.worktreeDir, "late-note.txt"), "not committed\n");
  };
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(triage.closed).toEqual([]);
  expect(reasonFor(triage, "late")).toContain("uncommitted");
  expect(findPipelineRecord("pipeline_late")!.state).toBe("needs_decision");
});

test("work reaching a lane's conversation between its last proof and the engine's admission refuses the close", async () => {
  const repo = repository();
  const registry = new AgentRegistry(path.join(held.dir, "fixture-agent-registry.json"));
  const conversations = new Map(["quiet", "messaged"].map(name => [name, registry.ensureConversation("codex", path.join(root, `${name}.jsonl`), "fixture").id]));
  const messaged = conversations.get("messaged")!;
  const reading = laneWorkStamp([messaged], registry);
  expect(laneWorkStamp([messaged], registry)).toBe(reading);
  const { rows, production } = storedLanes(repo, ["quiet", "messaged"], name => conversations.get(name)!);
  let asked = 0;
  const h = ports(rows, { ...production,
    workStamp: ids => laneWorkStamp(ids, registry),
    sources: { ...production.sources, liveness: async request => {
      /* The second proof of this lane has begun, and the message lands behind its activity read. */
      if (request.conversationId === messaged && ++asked === 2) registry.holdDelivery(messaged, "carry on", "fixture-delivery");
      return [{ conversationId: request.conversationId, ...exited }] as never;
    } },
  });
  const triage = await triageStuckLanes(PROJECT, h.value);
  expect(asked).toBe(2);
  expect(laneWorkStamp([messaged], registry)).not.toBe(reading);
  expect(reasonFor(triage, "messaged")).toContain("received new work");
  expect(findPipelineRecord("pipeline_messaged")!.state).toBe("needs_decision");
  /* The engine admits the lane nothing reached. */
  expect(triage.closed.map(row => row.pipelineId)).toEqual(["pipeline_quiet"]);
  expect(findPipelineRecord("pipeline_quiet")!.state).toBe("closed");
});
