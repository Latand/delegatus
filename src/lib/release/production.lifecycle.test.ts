import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as runModule from "./run";
import { ready } from "./policy.fixture";
import { releaseState } from "./policy";
import { mergedReleasePullRequests, releaseControllerForSources } from "./production";
import { releaseStages, releasePublishStages } from "./stages";
import { RELEASE_DEFAULTS } from "./settings";
import { mutateReleaseProject, readReleaseProject } from "./store";
import { normalizeStages } from "@/lib/pipelines/engine";
import { pipelineRoleLookup } from "@/lib/pipelines/roles";
import { buildPipeline } from "@/lib/pipelines/store";
import { resetAutoMergeForTests, sweepAutoMerge, type AutoMergePorts } from "@/lib/forge/autoMerge";
import { defaultSeatTickSettings, effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import type { SeatTickSources } from "@/lib/monitor/seatTickSources";
import type { CreatePipelineRequest, Pipeline } from "@/lib/pipelines/types";

const project = "release-lifecycle", at = "2026-11-01T00:00:00Z", head = "b".repeat(40);
const brief = { cut: "a".repeat(40), lastTag: "v1.0.0", changes: [], askBeforePublish: true };
let directory: string;
const originalState = process.env.LLV_STATE_DIR;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "release-lifecycle-"));
  process.env.LLV_STATE_DIR = directory;
  resetAutoMergeForTests();
});
afterEach(() => {
  process.env.LLV_STATE_DIR = originalState;
  resetAutoMergeForTests();
  fs.rmSync(directory, { recursive: true, force: true });
});
function lane(id: string, publish = false): Pipeline {
  const normalized = normalizeStages(publish ? releasePublishStages({ ...brief, commit: head, pr: 7 }) : releaseStages(brief), pipelineRoleLookup);
  expect(normalized.error).toBeUndefined();
  const row = buildPipeline({ id, task: publish ? "Реліз Delegatus: публікація" : "Реліз Delegatus", project,
    repoDir: process.cwd(), stages: normalized.stages!, srcPath: null, srcConversationId: null, now: at });
  return Object.assign(row, { state: "completed" as const, lastPassedCommit: head, baseRef: head, closedAt: at });
}
function merge(state: NonNullable<Pipeline["merge"]>["state"]): NonNullable<Pipeline["merge"]> {
  return { state, by: "auto-merge", repository: "example/release", prNumber: 7, policyChangedAt: at,
    reviewedHead: head, chain: [head], updates: [], seenChecks: [], head, headSeenAt: at, lastChecks: [], readAt: at,
    nextReadAt: null, requestedAt: at, mergedHead: state === "merged" ? head : null, mergeCommit: state === "merged" ? head : null,
    method: "squash", mergedAt: state === "merged" ? at : null, attempts: 1, reason: null, blockedAt: null, updatedAt: at };
}
function capture(sources: Partial<SeatTickSources>) {
  let ports!: runModule.ReleasePorts;
  const real = runModule.productionReleaseController;
  const spy = spyOn(runModule, "productionReleaseController").mockImplementation(value => { ports = value; return real(value); });
  try { return { controller: releaseControllerForSources(sources as SeatTickSources), get ports() { return ports; } }; }
  finally { spy.mockRestore(); }
}
function fixture() {
  const parent = lane("release-parent"), child = lane("refresh-child");
  for (const [row, epoch] of [[parent, 1], [child, 2]] as const) {
    row.delivery = { target: { repository: project, remote: "fixture", branch: "refs/heads/release", pr: 7 },
      disposition: "owner", publish: "enabled", active: false, ownerId: row.id, epoch, journal: [] };
  }
  parent.merge = { ...merge("refreshing"), refresh: { attempt: 1, base: head, head, key: "refresh", digest: "d", requestedAt: at, pipelineId: child.id } };
  child.refreshOf = { pipelineId: parent.id, base: head }; child.merge = merge("merged");
  const rows = [parent, child];
  const sources = { now: () => Date.parse(at), pipelines: () => rows, archivedPipelines: () => [], settings: () => defaultSeatTickSettings(project) };
  const adapter = capture(sources);
  adapter.ports.supersedingTag = async () => null;
  const requests: CreatePipelineRequest[] = [];
  adapter.ports.settings = () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12,
    updatedAt: at, setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null });
  adapter.ports.observe = async () => ({
    policy: { ...ready(), mainVersion: "1.1.0", deployments: [{ revision: brief.cut, at: 0 }] },
    repoDir: process.cwd(), src: "seat", recoveryForPipeline: parent.id,
    recovery: child.merge?.state === "merged" && child.merge.mergeCommit && child.merge.prNumber
      ? { commit: child.merge.mergeCommit, pr: child.merge.prNumber, cut: brief.cut } : null,
  });
  adapter.ports.create = async request => { requests.push(request); return "publisher"; };
  mutateReleaseProject(project, row => ({ ...row, live: { key: "release-key", cut: brief.cut, lastTag: brief.lastTag,
    trigger: "amount", startedAt: 0, taskId: "task", pipelineId: parent.id,
    request: { task: parent.task, repoDir: parent.repoDir, src: "seat", baseBranch: "main", publication: "remote-branch", stages: releaseStages(brief) } } }));
  return { parent, child, rows, sources, ...adapter, requests };
}

function sweepCachedMerge(rows: Pipeline[]) {
  return sweepAutoMerge({ now: () => Date.parse(at), loadPipelines: () => rows,
    mutate: async (id, change) => change(rows.find(row => row.id === id)!),
    setting: () => ({ enabled: true, changedAt: at, changedBy: "fixture" }),
    pullRequestOf: row => ({ repository: "example/release", number: row.delivery!.target.pr! }), cachedState: () => "merged",
    run: async () => { throw Error("unexpected forge read"); }, write: async () => { throw Error("unexpected write"); },
  } as AutoMergePorts);
}

test("a release follows its merged refresh delivery owner", async () => {
  const h = fixture();
  await sweepCachedMerge(h.rows);
  expect(h.parent.merge!.state).toBe("cancelled");
  expect(h.child.merge!.state).toBe("merged");
  await h.controller.reconcile(project);
  expect(readReleaseProject(project).live).toMatchObject({ phase: "publish", pipelineId: "publisher" });
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0].baseRef).toBe(head);
});

test("a closed preparation follows a merged successor delivery owner", async () => {
  const h = fixture();
  h.parent.state = "closed";
  await h.controller.reconcile(project);
  expect(readReleaseProject(project).live).toMatchObject({ phase: "publish", pipelineId: "publisher" });
  expect(h.requests[0].baseRef).toBe(head);
});

test.each(["open", "different-pr", "different-target", "different-project", "comparison", "wrong-owner", "same-epoch", "closed", "no-merge", "missing-commit"])(
  "%s successor cannot authorize publication", async barrier => {
    const h = fixture();
    if (barrier === "open") h.child.merge = merge("waiting-checks");
    if (barrier === "different-pr") { h.child.delivery!.target.pr = 8; h.child.merge!.prNumber = 8; }
    if (barrier === "different-target") { h.child.delivery!.target.repository = "other"; h.child.merge!.repository = "example/other"; }
    if (barrier === "different-project") h.child.project = "other";
    if (barrier === "comparison") h.child.delivery!.disposition = "comparison";
    if (barrier === "wrong-owner") h.child.delivery!.ownerId = "other";
    if (barrier === "same-epoch") h.child.delivery!.epoch = 1;
    if (barrier === "closed") h.child.state = "closed";
    if (barrier === "no-merge") h.child.merge = undefined;
    if (barrier === "missing-commit") h.child.merge!.mergeCommit = null;
    await h.controller.reconcile(project);
    expect(h.requests).toEqual([]);
    expect(readReleaseProject(project).live?.phase).toBeUndefined();
  });

// Retain the reviewer's real adapter observation, with local CLI/registry fixtures.
async function observe(rows: Pipeline[], archived: Pipeline[] = [], versionAhead = false, pullRequests: unknown[] = [], boundary: string | null = null, frozenCut?: string, releaseEnabled = false, realGit = false,
  registry: () => { version: string; gitHead?: string } | null = () => ({ version: "1.0.0" })) {
  const bin = path.join(directory, "bin"); fs.mkdirSync(bin, { recursive: true });
  const gitLogFile = path.join(directory, "git-log.jsonl");
  const pullRequestsFile = path.join(directory, "pull-requests.json");
  fs.writeFileSync(pullRequestsFile, JSON.stringify(pullRequests));
  const priorPath = process.env.PATH, priorFetch = globalThis.fetch;
  let archiveReads = 0;
  const script = `#!${process.execPath}\nconst tool=process.argv[1].split('/').at(-1),a=process.argv.slice(2);let out='';
if(tool==='git'){if(a[0]==='ls-remote')out='${"a".repeat(40)}\\trefs/tags/v1.0.0';else if(a[0]==='for-each-ref')out='1793318400';else if(a[0]==='rev-parse'&&a[1]==='refs/tags/v1.0.0')out='${"a".repeat(40)}';else if(a[0]==='rev-parse')out='${head}';else if(a[0]==='cat-file')out='object ${head}\\ntype commit\\ntag v1.0.0\\n\\nDelegatus 1.0.0${boundary ? `\\n\\nRelease-Cut: ${boundary}` : ""}';else if(a[0]==='ls-tree')out='package.json';else if(a[0]==='show')out=JSON.stringify({name:'package-example',version:'${versionAhead ? "1.1.0" : "1.0.0"}'});else if(a[0]==='log'){require('fs').appendFileSync(${JSON.stringify(gitLogFile)},JSON.stringify(a)+'\\n');out='${"f".repeat(40)} eligible change (#41)';}else if(a[0]==='diff')out='src/eligible.ts';}
if(tool==='gh'){if(a[0]==='repo')out='example/release';else if(a[0]==='pr'&&a[1]==='list')out=require('fs').readFileSync(${JSON.stringify(pullRequestsFile)},'utf8');else if(a[1]?.includes('/branches/'))out=JSON.stringify({protection:{required_status_checks:{contexts:[]}}});else if(a[1]?.includes('/check-runs'))out=JSON.stringify({check_runs:[]});else out=JSON.stringify({statuses:[]});}
if(tool==='bun')out=JSON.stringify({missing:[],chrome:'/fixture/chrome'});console.log(out);`;
  for (const name of realGit ? ["gh", "bun"] : ["git", "gh", "bun"]) fs.writeFileSync(path.join(bin, name), script, { mode: 0o700 });
  const withForge = async <T>(work: () => Promise<T>) => {
    process.env.PATH = bin + path.delimiter + priorPath;
    globalThis.fetch = (async () => {
      const manifest = registry();
      return manifest ? Response.json(manifest) : new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    try { return await work(); }
    finally { process.env.PATH = priorPath; globalThis.fetch = priorFetch; }
  };
  return withForge(async () => {
    const settings = { ...defaultSeatTickSettings(project), release: { ...RELEASE_DEFAULTS, enabled: releaseEnabled } };
    const adapter = capture({ now: () => Date.parse(at), pipelines: () => rows, archivedPipelines: () => { archiveReads++; return archived; },
      settings: () => settings, seatFor: () => ({ active: { conversationId: "seat" } }),
      registry: () => ({ conversation: () => ({ generations: [{ path: "fixture-seat" }] }) }),
    } as unknown as Partial<SeatTickSources>);
    const productionObserve = adapter.ports.observe;
    const observed = await productionObserve(project, frozenCut);
    if (!observed) throw new Error("fixture release is inapplicable");
    return { ...observed, ports: adapter.ports, controller: adapter.controller, productionObserve, withForge, archiveReads, pullRequestsFile,
      gitLogs: fs.existsSync(gitLogFile) ? fs.readFileSync(gitLogFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [] };
  });
}

function publisherObservation(result: Awaited<ReturnType<typeof observe>>, cut: string): runModule.ReleasePorts["observe"] {
  return async (...args) => {
    const observed = await result.productionObserve(...args);
    return observed && { ...observed, policy: { ...ready(), live: observed.policy.live, mainVersion: observed.policy.mainVersion,
      deployments: [{ revision: cut, at: 0 }] } };
  };
}

async function publisherFixture() {
  const h = fixture();
  for (const row of h.rows) row.delivery!.target.remote = "https://github.com/example/release.git";
  h.child.runs = [{ stageId: "review", attempts: [{ state: "passed", reviewHeadSha: head } as Pipeline["runs"][number]["attempts"][number]] }];
  const pr = { title: "Release 1.1.0", number: 7, baseRefName: "main", mergedAt: at, mergeCommit: { oid: head },
    headRefName: "release", headRefOid: head, isCrossRepository: false, body: `Release-Cut: ${brief.cut}` };
  const result = await observe(h.rows, [], true, [pr], null, brief.cut, true);
  h.ports.observe = publisherObservation(result, brief.cut);
  return { ...h, reconcile: () => result.withForge(() => h.controller.reconcile(project)) };
}

test.each(["paused", "running"] as const)("a %s comparison allows one publisher after handoff", async state => {
  const h = await publisherFixture();
  const comparison = lane("comparison");
  comparison.state = state;
  comparison.delivery = { ...h.parent.delivery!, disposition: "comparison", publish: "disabled" };
  h.rows.push(comparison);
  expect(await h.reconcile()).toBe("release: launched");
  await h.reconcile();
  expect(h.requests).toHaveLength(1);
  expect(readReleaseProject(project).live).toMatchObject({ phase: "publish", pipelineId: "publisher", releasePipelineId: h.parent.id });
});

test("a competing preparation blocks admission until only its comparison remains", async () => {
  const h = await publisherFixture();
  const owner = lane("competitor"), comparison = lane("comparison");
  owner.state = comparison.state = "paused";
  owner.delivery = { ...h.parent.delivery!, ownerId: owner.id, active: true,
    target: { ...h.parent.delivery!.target, branch: "refs/heads/another", pr: 8 } };
  comparison.delivery = { ...owner.delivery, disposition: "comparison", active: false, publish: "disabled" };
  h.rows.push(comparison, owner);
  expect(await h.reconcile()).toBe("release: release-in-flight");
  expect(h.requests).toEqual([]);
  owner.state = "closed";
  owner.delivery.active = false;
  expect(await h.reconcile()).toBe("release: launched");
  expect(h.requests).toHaveLength(1);
});

test("a cached outside merge cannot clear a parked competing release", async () => {
  const h = await publisherFixture();
  const owner = lane("competitor"), successor = lane("competitor-successor");
  owner.state = "paused";
  owner.delivery = { ...h.parent.delivery!, ownerId: owner.id, publish: "disabled",
    target: { ...h.parent.delivery!.target, branch: "refs/heads/another", pr: 8 } };
  successor.delivery = { ...owner.delivery, ownerId: successor.id, epoch: 2, publish: "enabled" };
  successor.runs = h.child.runs;
  successor.merge = { ...merge("cancelled"), prNumber: 8 };
  await sweepCachedMerge([owner, successor]);
  expect(successor.merge).toMatchObject({ state: "merged", by: "outside", mergeCommit: null, mergedHead: null });
  h.rows.push(owner, successor);
  expect(await h.reconcile()).toBe("release: release-in-flight");
  expect(h.requests).toEqual([]);
});

test("a parked preparation blocks without reading the archive when no release landed", async () => {
  const { parent } = fixture();
  parent.state = "needs_decision";
  parent.merge = merge("cancelled");
  const result = await observe([parent], Array.from({ length: 256 }, (_, i) => lane(`cold-${i}`)));
  expect(result.policy.live).toBe(true);
  expect(result.archiveReads).toBe(0);
});

test.each(["needs_decision", "paused", "forge"] as const)("a parked preparation follows its reviewed merged successor (%s)", async state => {
  const h = await publisherFixture();
  h.parent.state = state === "forge" ? "needs_decision" : state;
  h.parent.merge = merge("cancelled");
  if (state === "forge") h.child.merge = undefined;
  expect(await h.reconcile()).toBe("release: launched");
  expect(h.requests.map(request => request.baseRef)).toEqual([head]);
  expect(readReleaseProject(project).live?.releasePipelineId).toBe(h.parent.id);
});

test.each(["failed", "stale", "unrelated head", "active", "unmerged", "comparison", "missing review"])("a parked preparation waits on %s successor evidence", async barrier => {
  const h = await publisherFixture();
  h.parent.state = "needs_decision";
  if (barrier === "failed") h.child.runs[0].attempts[0].state = "failed";
  if (barrier === "stale") h.child.runs[0].attempts[0].reviewHeadSha = brief.cut;
  if (barrier === "unrelated head") {
    h.child.runs[0].attempts[0].reviewHeadSha = h.child.lastPassedCommit = h.child.merge!.reviewedHead = "c".repeat(40);
    h.child.merge!.chain = [h.child.lastPassedCommit];
  }
  if (barrier === "active") h.parent.delivery!.active = true;
  if (barrier === "unmerged") h.child.merge = merge("waiting-checks");
  if (barrier === "comparison") h.child.delivery!.disposition = "comparison";
  if (barrier === "missing review") h.child.runs = [];
  expect(await h.reconcile()).toBeNull();
  expect(h.requests).toEqual([]);
  expect(readReleaseProject(project).live?.pipelineId).toBe(h.parent.id);
});

test("a successful publish lane ceases to block future releases", async () => {
  const { policy, archiveReads } = await observe([lane("completed-publish", true)], Array.from({ length: 256 }, (_, i) => lane(`cold-${i}`)));
  expect(policy.live).toBe(false);
  expect(archiveReads).toBe(0);
  expect(await releaseState({ ...ready(), live: policy.live })).toMatchObject({ state: "due" });
});
test("production observation reports a version mismatch when only a local tag remains and no publisher is live", async () => {
  const publisher = lane("closed-publisher-observation", true);
  publisher.state = "closed";
  const { policy } = await observe([publisher], [], true);
  expect(policy.live).toBe(false);
  expect(policy).toMatchObject({ lastTag: { name: "v1.0.0", version: "1.0.0" }, mainVersion: "1.1.0" });
  expect(await releaseState({ ...ready(), mainVersion: policy.mainVersion, lastTag: policy.lastTag,
    registryHasTag: policy.registryHasTag })).toMatchObject({ state: "blocked", blocker: 11, reason: "release-version-mismatch" });
});
test("a cancelled completed preparation reports the version mismatch without reading cold lanes", async () => {
  const preparation = lane("cancelled-preparation");
  preparation.merge = merge("cancelled");
  preparation.delivery = { target: { repository: project, remote: "fixture", branch: "refs/heads/release", pr: 7 },
    disposition: "owner", publish: "enabled", active: false, ownerId: preparation.id, epoch: 1, journal: [] };
  const { policy } = await observe([preparation], Array.from({ length: 256 }, (_, i) => lane("cold-cancelled-" + i)), true);
  expect(policy.live).toBe(false);
  expect(await releaseState({ ...ready(), live: policy.live, mainVersion: policy.mainVersion, lastTag: policy.lastTag }))
    .toMatchObject({ state: "blocked", blocker: 11, reason: "release-version-mismatch" });
});
test("a completed preparation stopped by a closed PR is terminal for the live guard", async () => {
  const preparation = lane("closed-pr-preparation");
  preparation.merge = { ...merge("blocked"), reason: "the PR was closed" };
  preparation.delivery = { target: { repository: project, remote: "fixture", branch: "refs/heads/release", pr: 7 },
    disposition: "owner", publish: "enabled", active: false, ownerId: preparation.id, epoch: 1, journal: [] };
  const { policy } = await observe([preparation], [], true);
  expect(policy.live).toBe(false);
  expect(await releaseState({ ...ready(), live: policy.live, mainVersion: policy.mainVersion, lastTag: policy.lastTag }))
    .toMatchObject({ state: "blocked", blocker: 11, reason: "release-version-mismatch" });
});
test("production observation carries the prior Release-Cut into the generated changelog Git range", async () => {
  const repository = lane("boundary-observation-repository"); repository.task = "Maintenance lane"; repository.stages = [];
  const boundary = "d".repeat(40), cut = "e".repeat(40);
  const result = await observe([repository], [], false, [], boundary, cut);
  expect(result.policy.lastTag.boundary).toBe(boundary);
  expect(result.policy.changes).toEqual([{ subject: "eligible change (#41)", files: ["src/eligible.ts"] }]);
  expect(result.gitLogs[0]).toContain(`${boundary}..${cut}`);
});
test("a completed release-titled lane without release stages does not hold the in-flight guard", async () => {
  const manual = lane("manual-release-successor");
  manual.task = "Реліз 2.3.0: changelog correction";
  manual.stages = [];
  const { policy } = await observe([manual], [], true);
  expect(policy.live).toBe(false);
  expect(await releaseState({ ...ready(), live: policy.live, mainVersion: policy.mainVersion, lastTag: policy.lastTag }))
    .toMatchObject({ state: "blocked", blocker: 11, reason: "release-version-mismatch" });
});
test("production recovery retains all merged Release version PR candidates for proof", async () => {
  const commit = "c".repeat(40);
  const valid = { title: "Release 1.1.0", number: 23, baseRefName: "main", mergedAt: at, mergeCommit: { oid: commit } };
  const read = async (rows: unknown[]) => mergedReleasePullRequests("example/release", "1.1.0", head,
    async (...args) => args[0] === "show" ? JSON.stringify({ name: "package-example", version: "1.1.0" }) : "package.json",
    async () => JSON.stringify(rows));
  expect(await read([valid])).toEqual([{ commit, pr: 23, head: undefined, branch: undefined, body: undefined, sameRepository: false }]);
  expect(await read([{ ...valid, title: "Release 1.1.1" }])).toEqual([]);
  expect(await read([valid, { ...valid, number: 24 }])).toHaveLength(2);
});

test("production observer and controller recover the closed preparation at its recorded cut despite newer deployments", async () => {
  const preparation = lane("recovered-preparation");
  const commit = "c".repeat(40);
  preparation.merge = { ...merge("merged"), prNumber: 23, mergeCommit: commit };
  preparation.delivery = { target: { repository: project, remote: "https://github.com/example/release.git", branch: "refs/heads/release", pr: 23 },
    disposition: "owner", publish: "enabled", active: false, ownerId: preparation.id, epoch: 1, journal: [] };
  const oldCut = brief.cut, newerCut = "f".repeat(40);
  mutateReleaseProject(project, row => ({ ...row, request: { at, by: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null },
    history: [{ key: "release-key", cut: oldCut, lastTag: "v1.0.0", trigger: "amount", startedAt: Date.parse(at), taskId: "release-task",
      pipelineId: preparation.id, request: { task: preparation.task, repoDir: process.cwd(), baseRef: oldCut, stages: releaseStages(brief) } as never,
      outcome: "failed", at: Date.parse(at), reason: "release-merge-stopped: the PR was closed" }] }));
  const pullRequest = { title: "Release 1.1.0", number: 23, baseRefName: "main", mergedAt: at, mergeCommit: { oid: commit },
    headRefName: "release", headRefOid: head, isCrossRepository: false, body: `Release-Cut: ${oldCut}` };
  const result = await observe([preparation], [], true, [pullRequest], null, undefined, true);
  expect(result.recovery).toEqual({ commit, pr: 23, cut: oldCut });
  result.ports.settings = () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12,
    updatedAt: at, setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null });
  const observedRecovery: unknown[] = [];
  result.ports.observe = async (...args) => {
    const observed = await result.productionObserve(...args);
    observedRecovery.push(observed?.recovery ?? null);
    return observed && { ...observed, policy: { ...observed.policy, enabled: true, tickEnabled: true, mergeEnabled: true,
      checks: "green", tools: [],
      deployments: [{ revision: oldCut, at: Date.parse(at) - 8 * 3_600_000 }, { revision: newerCut, at: Date.parse(at) - 7 * 3_600_000 }],
      isAncestor: async (ancestor: string, descendant: string) => ancestor === descendant || ancestor === oldCut && descendant === newerCut } };
  };
  const admitted: CreatePipelineRequest[] = [];
  result.ports.task = () => "recovery-task";
  result.ports.taskDone = () => false;
  result.ports.create = async request => { admitted.push(request); return "recovery-publisher"; };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), Date.parse(at), 60_000) } as never;
  const launch = await result.withForge(() => result.controller.launchIfDue(input));
  if (launch !== "release: launched") throw new Error(`${launch}: ${JSON.stringify(observedRecovery)}`);
  expect(admitted).toHaveLength(1);
  expect(admitted[0]).toMatchObject({ baseRef: commit });
  const publishRequest = JSON.stringify(admitted[0]);
  expect(publishRequest).toContain(oldCut);
  expect(publishRequest).not.toContain(newerCut);
  expect(readReleaseProject(project).live).toMatchObject({ cut: oldCut, pipelineId: "recovery-publisher", phase: "publish" });
});

async function forgeRecovery(scenario: string, captureRecord?: string) {
  const repoDir = path.join(directory, "repo");
  fs.mkdirSync(repoDir);
  const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: repoDir, env: {
    ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at,
  } })).stdout.trim();
  const write = (file: string, content: string) => fs.writeFileSync(path.join(repoDir, file), content);
  const commit = async (message: string) => {
    await git("add", ".");
    await git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "Release Fixture");
  await git("config", "user.email", ["noreply", "example.invalid"].join("@"));
  await git("remote", "add", "origin", ".");
  write("package.json", '{"name":"package-example","version":"1.0.0"}\n');
  const previous = await commit("Previous release");
  await git("tag", "v1.0.0");
  write("baseline.txt", "Production change\n");
  const cut = await commit("Frozen cut");
  let reviewed: string;
  if (scenario === "earlier-main-content") {
    await git("checkout", "-b", "reviewed-release");
    write("CHANGELOG.md", "Reviewed release notes\n");
    write("package.json", '{"name":"package-example","version":"1.1.0"}\n');
    reviewed = await commit("Reviewed release");
    await git("checkout", "main");
    write("package.json", '{"name":"package-example","version":"1.1.0"}\n');
    write("CHANGELOG.md", "Reviewed release notes\n");
    write("temporary.txt", "temporary content\n");
    await commit("Unrelated main content");
    await git("checkout", "-b", "release");
    await git("rm", "temporary.txt");
    await commit("Remove temporary file");
  } else {
    await git("checkout", "-b", "release");
    if (captureRecord) {
      fs.mkdirSync(path.join(repoDir, "docs/media/readme"), { recursive: true });
      write("docs/media/readme/capture-run.json", captureRecord);
    }
    write("CHANGELOG.md", "Reviewed release notes\n");
    if (scenario === "rebase-range" || scenario === "rebase-range-mismatch") {
      await commit("Reviewed changelog");
      write("package.json", '{"name":"package-example","version":"1.1.0"}\n');
      reviewed = await commit("Reviewed version bump");
    } else {
      write("package.json", '{"name":"package-example","version":"1.1.0"}\n');
      reviewed = await commit("Reviewed release");
    }
  }
  await git("checkout", "main");
  write("product.txt", "Later product change\n");
  const companion = await commit("Companion from the batch");
  await git("checkout", "release");
  if (scenario === "exact" || scenario === "rebase-range" || scenario === "rebase-range-mismatch") await git("rebase", "main");
  else await git("merge", "--no-edit", "main");
  if (scenario === "rebase-range-mismatch") {
    write("extra-release.txt", "Unreviewed member\n");
    await commit("Unreviewed landing member");
  }
  if (scenario === "moved-head" || scenario === "moved-head-outside-receipt") {
    write("CHANGELOG.md", "Unreviewed release notes\n");
    await commit("Unreviewed PR update");
  }
  const forgeHead = await git("rev-parse", "HEAD");
  await git("checkout", "main");
  if (scenario !== "unmerged") {
    await git("merge", ...(["exact", "rebase-range", "rebase-range-mismatch"].includes(scenario) ? ["--ff-only"] : ["--squash"]), "release");
  }
  if (scenario === "changed-landing" || scenario === "blocked-mismatch") write("CHANGELOG.md", "Unreviewed release notes\n");
  const integrated = ["exact", "rebase-range", "rebase-range-mismatch", "unmerged"].includes(scenario)
    ? forgeHead : await commit("Land the release patch from the batch");

  const preparation = lane("forge-preparation");
  const reviewedHead = scenario === "exact" ? forgeHead : reviewed;
  Object.assign(preparation, { repoDir, baseRef: cut, lastPassedCommit: reviewedHead, publishedCommit: reviewedHead });
  preparation.runs = [{ stageId: "review", attempts: [{
    state: scenario === "unreviewed-preparation" ? "failed" : "passed", reviewHeadSha: reviewedHead,
  } as Pipeline["runs"][number]["attempts"][number]] }];
  preparation.delivery = { target: { repository: project, remote: "https://github.com/example/release.git", branch: "refs/heads/release" },
    disposition: "owner", publish: "enabled", active: false, ownerId: preparation.id, epoch: 1, journal: [] };
  if (scenario === "wrong-repository") preparation.delivery.target.remote = "https://github.com/example/other.git";
  if (scenario === "wrong-number") preparation.delivery.target.pr = 24;
  if (scenario === "blocked-mismatch") {
    preparation.merge = { ...merge("blocked"), prNumber: 23, reviewedHead: reviewed, reason: "the PR was closed" };
  }
  if (scenario === "moved-head-outside-receipt" || scenario === "outside-receipt") preparation.merge = { ...merge("merged"), by: "outside", prNumber: 23,
    repository: "example/release", mergeCommit: integrated };
  if (scenario.startsWith("engine-receipt")) preparation.merge = { ...merge("merged"), prNumber: 23,
    mergedHead: scenario === "engine-receipt-wrong-head" ? reviewed : forgeHead, mergeCommit: integrated };
  if (scenario === "engine-receipt-wrong-commit") {
    preparation.delivery.target.pr = 23;
    preparation.merge!.mergeCommit = companion;
  }
  if (scenario === "engine-receipt-wrong-number") preparation.merge!.prNumber = 24;
  if (scenario === "engine-receipt-wrong-repository") preparation.merge!.repository = "example/other";
  if (scenario === "closed-reviewed") preparation.state = "closed";
  const archived = [];
  if (scenario === "successor" || scenario === "foreign-successor" || scenario === "stale-successor") {
    preparation.state = "closed";
    preparation.lastPassedCommit = cut;
    preparation.publishedCommit = cut;
    preparation.runs = [];
    const successor = lane("forge-fix");
    Object.assign(successor, { repoDir, baseRef: cut, lastPassedCommit: reviewed, publishedCommit: reviewed,
      stages: preparation.stages.filter(stage => stage.id === "fix") });
    successor.delivery = { ...preparation.delivery, target: { ...preparation.delivery.target, pr: 23 },
      ownerId: successor.id, epoch: scenario === "stale-successor" ? 1 : 2 };
    if (scenario === "foreign-successor") successor.project = "another-project";
    archived.push(successor);
  }
  mutateReleaseProject(project, row => ({ ...row, history: [{
    key: "forge-release", cut, lastTag: "v1.0.0", trigger: "amount", startedAt: Date.parse(at),
    taskId: "release-task", pipelineId: preparation.id, request: null, outcome: "failed", at: Date.parse(at),
  }] }));
  const body = ["wrong-cut", "engine-receipt-wrong-cut"].includes(scenario) ? `Release-Cut: ${companion}`
    : scenario === "missing-cut" ? "Release notes"
    : scenario === "conflicting-cut" ? `Release-Cut: ${cut}\nRelease-Cut: ${companion}`
    : scenario === "successor" ? `Changelog up to production cut ${cut.slice(0, 10)}, with refreshed README pictures.`
    : `Release-Cut: ${cut}`;
  const suffixed = ["suffixed-title", "wrong-branch", "unmerged", "wrong-base"].includes(scenario) || scenario.startsWith("engine-receipt");
  const pr = { title: suffixed ? "Release 1.1.0 — release notes and screenshots" : "Release 1.1.0", number: 23,
    baseRefName: scenario === "wrong-base" ? "maintenance" : "main", mergedAt: scenario === "unmerged" ? null : at,
    mergeCommit: { oid: integrated }, headRefName: ["wrong-branch", "engine-receipt-wrong-branch"].includes(scenario) ? "another-release" : "release",
    headRefOid: forgeHead, isCrossRepository: ["fork", "engine-receipt-fork"].includes(scenario), body };
  let unrelated = null;
  if (scenario === "same-title") {
    write("README.md", "Unrelated follow-up\n");
    const unrelatedCommit = await commit("Unrelated README change");
    unrelated = { ...pr, number: 24, mergeCommit: { oid: unrelatedCommit },
      headRefName: "unrelated-readme", headRefOid: unrelatedCommit, body: "An unrelated merged PR" };
  }
  return { preparation, archived, pr, pullRequests: unrelated ? [pr, unrelated] : [pr], integrated, cut, previous, git };
}

test.each(["batch", "exact", "rebase-range", "same-title", "closed-reviewed", "successor"])("the %s forge landing recovers a release without a pipeline merge receipt", async scenario => {
  const h = await forgeRecovery(scenario);
  const result = await observe([h.preparation], h.archived, true, h.pullRequests, null, undefined, true, true);
  expect(result.recovery).toEqual({ commit: h.integrated, pr: 23, cut: h.cut });
  expect(result.policy.live).toBe(false);
});

test.each(["changed-landing", "blocked-mismatch", "moved-head", "moved-head-outside-receipt", "rebase-range-mismatch", "earlier-main-content", "unreviewed-preparation", "wrong-cut", "missing-cut", "conflicting-cut",
  "wrong-branch", "wrong-repository", "wrong-number", "fork", "foreign-successor", "stale-successor"])(
  "%s cannot supply release merge proof", async scenario => {
    const h = await forgeRecovery(scenario);
    const result = await observe([h.preparation], h.archived, true, h.pullRequests, null, undefined, true, true);
    expect(result.recovery).toEqual({ commit: h.integrated, pr: 23, cut: null });
  });

function saveLivePreparation(h: Awaited<ReturnType<typeof forgeRecovery>>) {
  mutateReleaseProject(project, row => ({
    ...row, history: [], live: { ...row.history[0], request: {
      task: h.preparation.task, repoDir: h.preparation.repoDir, src: "seat", baseBranch: "main", baseRef: h.cut,
      stages: releaseStages({ ...brief, cut: h.cut }),
    } },
  }));
}

test.each(["builder", "reviewer"] as const)("parked successor proof checks the %s role independently of the stage name", async roleId => {
  const h = await forgeRecovery("successor");
  saveLivePreparation(h);
  h.preparation.state = "needs_decision";
  const successor = h.archived[0];
  const id = roleId === "builder" ? "review" : "release-review";
  const normalized = normalizeStages([{ id, kind: "run", role: { roleId }, prompt: "Check the release notes.", next: null }], pipelineRoleLookup);
  expect(normalized.error).toBeUndefined();
  successor.stages = normalized.stages!;
  successor.runs = [{ stageId: id, attempts: [{
    state: "passed", report: { provenance: { head: successor.lastPassedCommit } },
  } as Pipeline["runs"][number]["attempts"][number]] }];
  const result = await observe([h.preparation], h.archived, true, [h.pr], null, h.cut, true, true);
  expect(result.recovery).toEqual({ commit: h.integrated, pr: h.pr.number, cut: roleId === "reviewer" ? h.cut : null });
});

test.each(["handoff", "recovery", "unchanged"])("both publisher stages can read the merged README capture on %s", async route => {
  const runId = "llv-readme-merged";
  const record = JSON.stringify({ runId }) + "\n";
  const h = await forgeRecovery("successor", record);
  const successor = h.archived[0];
  if (route !== "recovery") {
    saveLivePreparation(h);
    successor.merge = { ...merge("merged"), prNumber: 23, mergedHead: h.pr.headRefOid, mergeCommit: h.integrated };
  }
  for (const source of [h.preparation, successor]) {
    const folder = path.join(directory, "evidence", source.id, "readme");
    fs.mkdirSync(folder, { recursive: true });
    const merged = source === (route === "unchanged" ? h.preparation : successor);
    fs.writeFileSync(path.join(folder, `${runId}.json`), merged ? record : record.replace("merged", "former"));
  }
  const result = await observe([h.preparation], h.archived, true, [h.pr], null, undefined, true, true);
  result.ports.observe = publisherObservation(result, h.cut);
  result.ports.task = () => "recovery-task";
  result.ports.taskDone = () => false;
  const admitted: CreatePipelineRequest[] = [];
  result.ports.create = async request => { admitted.push(request); return "publisher"; };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 }, settings: { enabled: true } } as never;
  expect(await result.withForge(() => result.controller.launchIfDue(input))).toBe("release: launched");
  expect(readReleaseProject(project).live?.releasePipelineId).toBe(h.preparation.id);
  expect(admitted).toHaveLength(1);
  const evidence = path.join(directory, "evidence", "publisher");
  expect(admitted[0].stages.map(stage => stage.id)).toEqual(["review", "publish"]);
  for (const stage of admitted[0].stages) {
    const value = stage.prompt!.match(/LLV_README_EVIDENCE_DIR="([^"]+)"/)![1];
    expect(fs.readFileSync(path.join(value.replace("$LLV_EVIDENCE_DIR", evidence), `${runId}.json`), "utf8")).toBe(record);
  }
  if (route === "unchanged") {
    fs.unlinkSync(path.join(directory, "evidence", h.preparation.id, "readme", `${runId}.json`));
    const missing = await result.withForge(() => result.productionObserve(project, h.cut));
    expect(missing?.recovery?.commit).toBe(h.integrated);
    expect(missing?.capturePipelineId).toBeUndefined();
  }
});

test.each(["batch", "suffixed-title", "wrong-branch", "unmerged", "wrong-base", "outside-receipt", "engine-receipt",
  "engine-receipt-wrong-cut", "engine-receipt-wrong-branch", "engine-receipt-fork", "engine-receipt-wrong-head",
  "engine-receipt-wrong-commit", "engine-receipt-wrong-number", "engine-receipt-wrong-repository", "engine-receipt-forge-unavailable",
  "changed-landing", "moved-head-outside-receipt", "proof-withdrawn"])("a live preparation hands off only proven %s content", async scenario => {
  const h = await forgeRecovery(scenario);
  saveLivePreparation(h);
  const result = await observe([h.preparation], [], true, [h.pr], null, undefined, true, true);
  if (["unmerged", "wrong-base"].includes(scenario)) expect(result.recovery).toBeNull();
  let observations = 0;
  result.ports.observe = async (...args) => {
    const observed = await result.productionObserve(...args);
    if (++observations === 1) {
      if (scenario === "proof-withdrawn") fs.writeFileSync(result.pullRequestsFile, "[]");
      if (scenario === "engine-receipt-forge-unavailable") fs.unlinkSync(result.pullRequestsFile);
    }
    return observed && { ...observed,
      policy: { ...observed.policy, ...(scenario.startsWith("engine-receipt") ? { minChanges: 0, minGapHours: 0,
        lastTag: { ...observed.policy.lastTag, at: Date.parse(at) - 24 * 3_600_000 } } : {}),
      tickEnabled: true, mergeEnabled: true,
      deployments: [{ revision: h.cut, at: Date.parse(at) - 8 * 3_600_000 }] } };
  };
  const admitted: CreatePipelineRequest[] = [];
  result.ports.create = async request => { admitted.push(request); return "forge-publisher"; };
  const reconciled = await result.withForge(() => result.controller.reconcile(project));
  if (["batch", "suffixed-title", "outside-receipt", "engine-receipt"].includes(scenario)) {
    expect(reconciled).toBe("release: launched");
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({ baseRef: h.integrated });
    expect(admitted[0].stages.map(stage => stage.id)).toEqual(["review", "publish"]);
    expect(admitted[0].stages.at(-1)?.role?.params).toEqual({ sha: h.integrated, mode: "release" });
    expect(readReleaseProject(project).live).toMatchObject({ cut: h.cut, pipelineId: "forge-publisher", phase: "publish" });
  } else if (scenario === "engine-receipt-forge-unavailable") {
    expect(admitted).toEqual([]);
    expect(reconciled).toBe("release: forge evidence unavailable");
    const saved = readReleaseProject(project).live;
    expect(saved).toMatchObject({ key: "forge-release:publish", cut: h.cut, phase: "publish", pipelineId: null,
      releasePipelineId: h.preparation.id, request: { baseRef: h.integrated } });
    expect(readReleaseProject(project).history).toEqual([]);
    fs.writeFileSync(result.pullRequestsFile, JSON.stringify([h.pr]));
    const restarted = runModule.productionReleaseController(result.ports);
    expect(await result.withForge(() => restarted.reconcile(project))).toBe("release: launched");
    expect(await result.withForge(() => restarted.reconcile(project))).toBe("release: pipeline unreadable");
    expect(admitted).toEqual([saved!.request!]);
    expect(readReleaseProject(project).live).toEqual({ ...saved!, pipelineId: "forge-publisher" });
  } else if (scenario === "proof-withdrawn") {
    expect(reconciled).toBe("release: recovery-candidate-changed");
    expect(admitted).toEqual([]);
    expect(readReleaseProject(project).live).toBeNull();
    expect(readReleaseProject(project).history.at(-1)?.reason).toBe("release-recovery-evidence-changed");
  } else {
    expect(admitted).toEqual([]);
    expect(reconciled).toBeNull();
    if (scenario.startsWith("engine-receipt-")) expect(result.recovery?.cut).toBeNull();
    expect(readReleaseProject(project).live?.pipelineId).toBe(h.preparation.id);
  }
});

test.each([["integration ancestry", 1], ["integration ancestry", 128], ["cut ancestry", 128],
  ["abbreviated cut with receipt", 128], ["abbreviated cut without receipt", 128]] as const)(
  "Git %s exit %i distinguishes withdrawn proof from an unavailable read", async (evidence, exitCode) => {
  const h = await forgeRecovery(evidence === "abbreviated cut without receipt" ? "suffixed-title" : "engine-receipt");
  const abbreviated = evidence.startsWith("abbreviated");
  const shortCut = h.cut.slice(0, 10);
  if (abbreviated) h.pr.body = `Changelog up to production cut ${shortCut}.`;
  saveLivePreparation(h);
  const result = await observe([h.preparation], [], true, [h.pr], null, undefined, true, true);
  const gitShim = path.join(directory, "bin", "git");
  const gitPath = (process.env.PATH ?? "").replaceAll("'", "'\\''");
  const failure = abbreviated
    ? `[ "$1" = rev-parse ] && [ "$2" = --verify ] && [ "$3" = "${shortCut}^{commit}" ]`
    : `[ "$1" = merge-base ] && [ "$2" = --is-ancestor ] && [ "$3" = "${evidence === "integration ancestry" ? h.integrated : h.cut}" ]`;
  let first = true;
  result.ports.observe = async (...args) => {
    const observed = await result.productionObserve(...args);
    if (first) {
      first = false;
      expect(observed?.recovery).toEqual({ commit: h.integrated, pr: 23, cut: h.cut });
      fs.writeFileSync(gitShim, `#!/bin/sh
offset=0
if [ "$1" = --no-replace-objects ]; then shift; offset=1; fi
if ${failure}; then exit ${exitCode}; fi
if [ "$offset" = 1 ]; then set -- --no-replace-objects "$@"; fi
PATH='${gitPath}' exec git "$@"
`, { mode: 0o700 });
    }
    return observed && { ...observed, policy: { ...observed.policy, tickEnabled: true, mergeEnabled: true, minChanges: 0,
      minGapHours: 0, lastTag: { ...observed.policy.lastTag, at: 0 }, deployments: [{ revision: h.cut, at: 0 }] } };
  };
  const admitted: { request: CreatePipelineRequest; key: string }[] = [];
  result.ports.create = async (request, key) => { admitted.push({ request, key }); return "forge-publisher"; };
  const reconciled = await result.withForge(() => result.controller.reconcile(project));
  expect(admitted).toEqual([]);
  const saved = readReleaseProject(project);
  if (exitCode === 1) {
    expect(reconciled).toBe("release: recovery-candidate-changed");
    expect(saved).toMatchObject({ live: null, history: [{ outcome: "failed", reason: "release-recovery-evidence-changed" }] });
    return;
  }
  expect(reconciled).toBe("release: forge evidence unavailable");
  expect(saved).toMatchObject({ history: [], live: { phase: "publish", key: "forge-release:publish", pipelineId: null,
    releasePipelineId: h.preparation.id, request: { baseRef: h.integrated } } });
  fs.unlinkSync(gitShim);
  const restarted = runModule.productionReleaseController(result.ports);
  expect(await result.withForge(() => restarted.reconcile(project))).toBe("release: launched");
  expect(await result.withForge(() => restarted.reconcile(project))).toBe("release: pipeline unreadable");
  expect(admitted).toEqual([{ request: saved.live!.request!, key: saved.live!.key }]);
  expect(readReleaseProject(project).live).toEqual({ ...saved.live!, pipelineId: "forge-publisher" });
});

test.each([
  ["suffixed-title", "reconcile"], ["engine-receipt", "reconcile"],
  ["suffixed-title", "launchIfDue"], ["engine-receipt", "launchIfDue"],
  ["unmerged", "reconcile"], ["unmerged", "launchIfDue"],
] as const)("the %s preparation at the tagged version is reconciled by %s", async (scenario, entryPoint) => {
  const h = await forgeRecovery(scenario);
  if (scenario !== "unmerged") await h.git("revert", "--no-edit", h.integrated);
  saveLivePreparation(h);
  const before = readReleaseProject(project).live;
  const result = await observe([h.preparation], [], false, [h.pr], null, undefined, true, true);
  result.ports.create = async () => { throw new Error("unexpected publisher"); };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), Date.parse(at), 60_000) } as never;
  const detail = await result.withForge(() => entryPoint === "reconcile"
    ? result.controller.reconcile(project) : result.controller.launchIfDue(input));
  const saved = readReleaseProject(project);
  if (scenario === "unmerged") {
    expect(detail).toBeNull();
    expect(saved).toMatchObject({ live: before, history: [] });
  } else {
    expect(saved).toMatchObject({ live: null, history: [{ outcome: "failed", reason: "release-version-reverted",
      pipelineId: h.preparation.id, lastTag: "v1.0.0" }] });
    if (entryPoint === "reconcile") expect(detail).toBe("release: release-version-reverted");
    else expect(saved.observation?.lastTag).toBe("v1.0.0");
    const observed = await result.withForge(() => result.productionObserve(project));
    expect(observed?.policy.live).toBe(false);
  }
});

test.each(["suffixed-title", "engine-receipt"])("reverting the main version during the %s handoff clears the release slot on the next tick", async scenario => {
  const h = await forgeRecovery(scenario);
  saveLivePreparation(h);
  const result = await observe([h.preparation], [], true, [h.pr], null, undefined, true, true);
  let reverted = false;
  result.ports.observe = async (...args) => {
    const observed = await result.productionObserve(...args);
    if (!reverted) {
      expect(observed?.recovery).toEqual({ commit: h.integrated, pr: 23, cut: h.cut });
      await h.git("revert", "--no-edit", h.integrated);
      reverted = true;
    }
    return observed && { ...observed, policy: { ...observed.policy, tickEnabled: true, mergeEnabled: true } };
  };
  result.ports.create = async () => { throw new Error("unexpected publisher"); };
  expect(await result.withForge(() => result.controller.reconcile(project))).toBe("release: release-version-reverted");
  const saved = readReleaseProject(project);
  expect(saved).toMatchObject({ live: null, history: [{ outcome: "failed", reason: "release-version-reverted",
    releasePipelineId: h.preparation.id, pipelineId: null, lastTag: "v1.0.0" }] });
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), Date.parse(at), 60_000) } as never;
  const restarted = runModule.productionReleaseController(result.ports);
  expect(await result.withForge(() => restarted.launchIfDue(input))).toBe("release: no-cut");
  expect(readReleaseProject(project)).toMatchObject({ live: null, history: saved.history, observation: { lastTag: "v1.0.0" } });
});

test.each(["suffixed-title", "engine-receipt"])("the %s preparation waits for the npm revision of its covering tag", async scenario => {
  const h = await forgeRecovery(scenario);
  await h.git("tag", "-a", "v1.1.0", h.integrated, "-m", "Delegatus 1.1.0", "-m", `Release-Cut: ${h.cut}`);
  saveLivePreparation(h);
  let manifest: { version: string; gitHead?: string } | null = null;
  const result = await observe([h.preparation], [], false, [h.pr], null, undefined, true, true, () => manifest);
  const admitted: CreatePipelineRequest[] = [];
  result.ports.create = async request => { admitted.push(request); return "duplicate-publisher"; };
  for (const pending of [null, { version: "1.1.0", gitHead: h.cut }, { version: "1.1.0" }]) {
    manifest = pending;
    expect(await result.withForge(() => result.controller.reconcile(project))).toBeNull();
    const saved = readReleaseProject(project);
    expect(saved.live?.pipelineId).toBe(h.preparation.id);
    expect(saved.history).toEqual([]);
  }
  manifest = { version: "1.1.0", gitHead: h.integrated };
  expect(await result.withForge(() => result.controller.reconcile(project))).toBe("release: superseded");
  const saved = readReleaseProject(project);
  expect(saved.live).toBeNull();
  expect(saved.history).toHaveLength(1);
  expect(saved.history[0]).toMatchObject({ cut: h.cut, pipelineId: h.preparation.id, outcome: "superseded",
    reason: "published-tag: v1.1.0", at: Date.parse(at) });
  expect(await result.withForge(() => result.controller.reconcile(project))).toBeNull();
  expect((await result.withForge(() => result.productionObserve(project)))?.policy.live).toBe(false);
  expect(admitted).toEqual([]);
});

test.each(["older", "covering", "missing", "lightweight"])("a published tag with %s cut evidence settles only a covered preparation", async boundary => {
  const h = await forgeRecovery("suffixed-title");
  const covering = boundary === "covering";
  const annotation = boundary === "lightweight" ? [] : ["-a", "-m", "Delegatus 1.1.0"];
  if (boundary === "older" || covering) annotation.push("-m", `Release-Cut: ${covering ? h.cut : h.previous}`);
  await h.git("tag", ...annotation, "v1.1.0", h.integrated);
  saveLivePreparation(h);
  const result = await observe([h.preparation], [], false, [h.pr], null, undefined, true, true,
    () => ({ version: "1.1.0", gitHead: h.integrated }));
  result.ports.create = async () => { throw new Error("unexpected publisher"); };
  expect(await result.withForge(() => result.controller.reconcile(project))).toBe(covering ? "release: superseded" : null);
  expect(readReleaseProject(project).live?.pipelineId).toBe(covering ? undefined : h.preparation.id);
});

test("a tag arriving during the engine handoff keeps the saved claim pending until npm agrees", async () => {
  const h = await forgeRecovery("engine-receipt");
  saveLivePreparation(h);
  let manifest: { version: string; gitHead?: string } | null = { version: "1.0.0" };
  const result = await observe([h.preparation], [], true, [h.pr], null, undefined, true, true, () => manifest);
  result.ports.observe = async (...args) => {
    const observed = await result.productionObserve(...args);
    if (observed?.recovery?.cut === h.cut) {
      await h.git("tag", "-a", "v1.1.0", h.integrated, "-m", "Delegatus 1.1.0", "-m", `Release-Cut: ${h.cut}`);
      manifest = null;
    }
    return observed;
  };
  result.ports.create = async () => { throw new Error("unexpected publisher"); };
  expect(await result.withForge(() => result.controller.reconcile(project))).toBe("release: release-in-flight");
  expect(readReleaseProject(project)).toMatchObject({
    live: { phase: "publish", releasePipelineId: h.preparation.id, pipelineId: null }, history: [],
  });
  manifest = { version: "1.1.0", gitHead: h.integrated };
  expect(await result.withForge(() => runModule.productionReleaseController(result.ports).reconcile(project))).toBe("release: superseded");
  expect(readReleaseProject(project)).toMatchObject({ live: null, history: [{ outcome: "superseded", releasePipelineId: h.preparation.id }] });
});

test("a superseded preparation stays terminal after history rolls over and the watcher restarts", async () => {
  const h = await forgeRecovery("suffixed-title");
  await h.git("tag", "-a", "v1.1.0", h.integrated, "-m", "Delegatus 1.1.0", "-m", `Release-Cut: ${h.cut}`);
  saveLivePreparation(h);
  const closed = lane("closed-publisher", true);
  closed.state = "closed";
  const manifest = { version: "1.1.0", gitHead: h.integrated };
  const result = await observe([h.preparation, closed], [], false, [h.pr], null, undefined, true, true, () => manifest);
  expect(result.policy.live).toBe(true);
  expect(await result.withForge(() => result.controller.reconcile(project))).toBe("release: superseded");
  const superseded = readReleaseProject(project).history[0]!;
  for (let index = 0; index < 11; index++) {
    mutateReleaseProject(project, row => ({ ...row, live: { ...superseded, key: `later-${index}`, pipelineId: closed.id, phase: "publish" } }));
    expect(await result.controller.reconcile(project)).toBe("release: failed");
  }
  const { history } = readReleaseProject(project);
  expect(history).toHaveLength(10);
  expect(history.every(run => run.outcome === "failed")).toBe(true);

  const script = `
    globalThis.fetch = async () => Response.json(${JSON.stringify(manifest)});
    const {spyOn} = await import("bun:test");
    const run = await import(${JSON.stringify(new URL("./run.ts", import.meta.url).href)});
    const {releaseControllerForSources} = await import(${JSON.stringify(new URL("./production.ts", import.meta.url).href)});
    const preparation = ${JSON.stringify(h.preparation)};
    if (process.argv[2] === "active") preparation.merge = ${JSON.stringify(merge("waiting-checks"))};
    let ports;
    const spy = spyOn(run, "productionReleaseController").mockImplementation(value => { ports = value; return {}; });
    releaseControllerForSources({ now: () => Date.parse(${JSON.stringify(at)}), pipelines: () => [preparation], archivedPipelines: () => [],
      settings: () => (${JSON.stringify(defaultSeatTickSettings(project))}), seatFor: () => ({ active: { conversationId: "seat" } }),
      registry: () => ({ conversation: () => ({ generations: [{ path: "fixture-seat" }] }) }) });
    spy.mockRestore();
    console.log(JSON.stringify((await ports.observe(${JSON.stringify(project)})).policy.live));
  `;
  const scriptPath = path.join(directory, "restart-guard.ts");
  fs.writeFileSync(scriptPath, script);
  for (const [mode, live] of [["settled", false], ["active", true]] as const) {
    const child = await result.withForge(() => promisify(execFile)(process.execPath, [scriptPath, mode], { timeout: 30_000 }));
    expect(JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1)!)).toBe(live);
  }
});

test("a completed merged preparation needs no archived successor lookup", async () => {
  const preparation = lane("completed-merged-preparation");
  preparation.merge = merge("merged");
  preparation.delivery = { target: { repository: project, remote: "fixture", branch: "refs/heads/release", pr: 7 },
    disposition: "owner", publish: "enabled", active: false, ownerId: preparation.id, epoch: 1, journal: [] };
  const { policy, archiveReads } = await observe([preparation], Array.from({ length: 256 }, (_, i) => lane(`cold-${i}`)));
  expect(policy.live).toBe(false);
  expect(archiveReads).toBe(0);
});
test.each(["running", "needs_decision", "preparing", "legacy"])("%s release still blocks another release", async state => {
  const row = lane("blocking", state !== "preparing");
  if (state === "running" || state === "needs_decision") row.state = state;
  if (state === "legacy") row.stages.unshift(lane("prepare").stages[0]);
  const { policy } = await observe([row]);
  expect(policy.live).toBe(true);
  expect(await releaseState({ ...ready(), requested: true, live: policy.live })).toMatchObject({ reason: "release-in-flight" });
});
test.each([false, true])("merged successor is excluded from in-flight, archived=%s", async archived => {
  const h = fixture();
  const observed = await observe(archived ? [h.parent] : h.rows, archived ? [h.child] : []);
  expect(observed.policy.live).toBe(false);
  expect(observed.archiveReads).toBe(1);
  h.child.merge = merge("waiting-checks");
  expect((await observe(h.rows)).policy.live).toBe(true);
});

test("a lost successor handoff receipt recovers one real publish lane across process restarts", async () => {
  const h = fixture();
  const fixturePath = path.join(directory, "lanes.json");
  fs.writeFileSync(fixturePath, JSON.stringify(h.rows));
  const script = `
    const fs = await import("node:fs");
    const rows = JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath)}, "utf8"));
    const {spyOn} = await import("bun:test");
    const run = await import(${JSON.stringify(new URL("./run.ts", import.meta.url).href)});
    const {releaseControllerForSources, createReleasePipeline} = await import(${JSON.stringify(new URL("./production.ts", import.meta.url).href)});
    const {createPipelineFromRequest} = await import(${JSON.stringify(new URL("../pipelines/engine.ts", import.meta.url).href)});
    const {pipelineRoleLookup} = await import(${JSON.stringify(new URL("../pipelines/roles.ts", import.meta.url).href)});
    const {loadPipelines} = await import(${JSON.stringify(new URL("../pipelines/store.ts", import.meta.url).href)});
    const {readReleaseProject} = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const project = ${JSON.stringify(project)}, at = ${JSON.stringify(at)};
    let ports;
    const real = run.productionReleaseController;
    const spy = spyOn(run, "productionReleaseController").mockImplementation(value => {ports=value; return real(value);});
    const controller = releaseControllerForSources({now:()=>Date.parse(at), settings:()=>({release:{enabled:true,askBeforePublish:true}}),
      pipelines:()=>[...rows, ...loadPipelines()], archivedPipelines:()=>[]});
    spy.mockRestore();
    ports.supersedingTag = async () => null;
    ports.observe = async()=>({policy:{...${JSON.stringify({ ...ready(), mainVersion: "1.1.0", deployments: [{ revision: brief.cut, at: 0 }] })},isAncestor:()=>true},
      repoDir:process.cwd(),src:"seat",recoveryForPipeline:rows[0].id,
      recovery:{commit:${JSON.stringify(head)},pr:7,cut:${JSON.stringify(brief.cut)}}});
    const enginePorts = {roleLookup:pipelineRoleLookup,projectForCwd:()=>project,sourcePathAllowed:()=>true,conversationIdForPath:()=>"creator",now:()=>at,
      preflightRepo:async()=>({ok:true,repoDir:process.cwd(),gitCommonDir:process.cwd()+"/.git",worktreeParent:process.cwd()}),
      exec:async(_file,args)=>{
        if(args.length===1&&args[0]==="remote")return {code:0,stdout:"origin\\n",stderr:""};
        if(args[0]==="-c"&&args[2]==="remote"&&args[3]==="-v"){
          const probe=/^remote\\.([^=]+)\\.url=(.*)$/.exec(args[1]);
          if(probe)return {code:0,stdout:probe[1]+"\\t"+probe[2]+" (fetch)\\n"+probe[1]+"\\t"+probe[2]+" (push)\\n",stderr:""};
        }
        return {code:0,stdout:args[0]==="rev-parse"?${JSON.stringify(head)}:process.cwd()+"/fixture.git",stderr:""};
      }};
    let creates=0,error=null;
    ports.create=async(request,key)=>{creates++;const id=await createReleasePipeline(request,key,(req,_p,options)=>createPipelineFromRequest(req,enginePorts,options));
      if(process.argv[2]==="lose")throw new Error("lost receipt");return id;};
    try{await controller.reconcile(project);}catch(e){error=e.message;}
    console.log(JSON.stringify({error,creates,row:readReleaseProject(project),lanes:loadPipelines().map(p=>({id:p.id,baseRef:p.baseRef,creationRequest:p.creationRequest}))}));
  `;
  const scriptPath = path.join(directory, "restart.ts");
  fs.writeFileSync(scriptPath, script);
  const restart = async (mode: string) => {
    const child = await promisify(execFile)(process.execPath, [scriptPath, mode], { env: { ...process.env }, timeout: 30_000 });
    const result = child.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    try { return JSON.parse(result); }
    catch { throw new Error(`release child returned invalid JSON: ${child.stdout.slice(0, 500)} ${child.stderr.slice(0, 500)}`); }
  };
  const lost = await restart("lose");
  expect(lost.error).toBe("lost receipt");
  expect(lost.creates).toBe(1);
  expect(lost.lanes).toHaveLength(1);
  expect(lost.row.live).toMatchObject({ phase: "publish", pipelineId: null });
  for (const mode of ["recover", "again"]) {
    const next = await restart(mode);
    expect(next.error).toBeNull(); expect(next.creates).toBe(0);
    expect(next.lanes).toEqual(lost.lanes);
    expect(next.lanes[0]).toMatchObject({ baseRef: head, creationRequest: { key: "release-key:publish" } });
    expect(next.row.live).toMatchObject({ phase: "publish", pipelineId: lost.lanes[0].id });
  }
});

test("release successor lookup hydrates the selected archived owner", async () => {
  const { savePipelines, archiveSettledPipelines, loadArchivedPipelinesForListAsync, loadArchivedPipelinesForList } = await import("@/lib/pipelines/store");
  const h = fixture();
  h.child.cursor = null;
  savePipelines([h.child]);
  expect(await archiveSettledPipelines(Date.parse(at) + 10 * 86_400_000)).toBe(1);
  const projected = capture({ ...h.sources, pipelines: () => [h.parent],
    archivedPipelinesAsync: loadArchivedPipelinesForListAsync, archivedPipelines: loadArchivedPipelinesForList });
  expect(await projected.ports.pipeline(h.parent.id)).toEqual(await h.ports.pipeline(h.parent.id));
  expect(await projected.ports.pipeline(h.child.id)).toMatchObject({ merged: true, mergeCommit: head });
});

test("a running release lane can reconcile while the archive is unavailable", async () => {
  const running = lane("running-release");
  running.state = "running";
  const adapter = capture({ pipelines: () => [running],
    archivedPipelinesAsync: async () => { throw new Error("archive unavailable"); } });
  expect(await adapter.ports.pipeline(running.id)).toMatchObject({ state: "running" });
  await expect(Promise.resolve(adapter.ports.pipeline("missing"))).rejects.toThrow("archive unavailable");
});
