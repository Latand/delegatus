import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { caseSensitiveAppFixture } from "./appWrite.fixture";
import { fixtureNoreply, seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";

import { deepFreeze } from "@/lib/deepFreeze";
import type { Pipeline, PipelineMerge } from "@/lib/pipelines/types";
import type { MergeOnReviewSetting } from "@/lib/projects/settings";

/* The merge runner (#2187 §4.3-§4.4) against a fake `gh` and clock: invented
   repositories, heads and checks, no network. The stores resolve their state
   directory at import, so a sandbox is pinned first. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-auto-merge-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;
seedForgeCommitAccount(sandbox);

const {
  MERGE_POLL_MS, MERGE_REASONS, MERGE_SETTLE_MS, MERGE_WAIT_LIMIT_MS, decideMerge, parsePullRequestView, lanePullRequest, mergeEligible, productionAutoMergePorts, resetAutoMergeForTests, rollupChecks, scheduleAutoMerge, sweepAutoMerge, sweepTaskFinishes,
} = await import("./autoMerge");
const { ForgeAppTokenSource, ForgeAppWriteRefused, forgeAppWriter, forgeWriter } = await import("./appWrite");
const { DELEGATUS_COAUTHOR } = await import("@/lib/git/repositoryCommitIdentity");
const { branchRequirementsFile } = await import("./branchRequirements");
const { statePath } = await import("@/lib/configDir");
const { pipelineGraphError } = await import("../pipelines/store");

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const REPO = "acme/widgets";
const T0 = Date.parse("2026-09-25T10:00:00Z");
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const HEAD_X = "e".repeat(40);
const MAIN_1 = "1".repeat(40);
const MAIN_2 = "2".repeat(40);
const iso = (ms: number) => new Date(ms).toISOString();
/** The stop a plan-restricted base with no required-check declaration names. */
const PLAN_UNKNOWN_STEP = "GitHub branch protection unreadable on this plan: name the checks to wait for in "
  + '.delegatus/required-checks.json on main (for example {"requiredChecks":["ci"]}) and retry the merge, or merge the PR by hand';

const BUILDER = { engine: "claude", model: null, effort: null, roleId: null, access: "read-write", promptScaffold: null };
const REVIEWER = { ...BUILDER, access: "read-only" };

type Attempt = { n: number; state: string; budgetSpent?: boolean; activatedBy?: unknown };

function lane(id: string, extra: { closedAt?: number; reviews?: Attempt[]; builds?: Attempt[]; stages?: unknown[]; acceptances?: unknown[]; head?: string } = {}): Pipeline {
  return {
    id,
    project: "repo-fixture",
    task: `lane ${id}`,
    taskIds: [],
    state: "completed",
    closedAt: iso(extra.closedAt ?? T0 - 1_000),
    hiddenAt: null,
    createdAt: iso(T0 - 3_600_000),
    lastPassedCommit: extra.head ?? HEAD_A,
    stages: extra.stages ?? [
      { id: "build", kind: "run", prompt: "build", next: "review", onFail: null, effectiveRole: BUILDER },
      { id: "review", kind: "run", prompt: "review", next: null, onFail: { to: "build", maxRounds: 2 }, effectiveRole: REVIEWER },
    ],
    runs: [
      { stageId: "build", attempts: (extra.builds ?? [{ n: 1, state: "passed" }]).map((attempt) => ({ effectiveRole: BUILDER, ...attempt })) },
      { stageId: "review", attempts: (extra.reviews ?? [{ n: 1, state: "passed" }]).map((attempt) => ({ effectiveRole: REVIEWER, ...attempt })) },
    ],
    reviewAcceptances: extra.acceptances ?? [],
  } as unknown as Pipeline;
}

function completedDelivery(record: Pipeline): NonNullable<Pipeline["delivery"]> {
  return { target: { repository: record.project, remote: `https://github.com/${REPO}.git`, branch: "refs/heads/delivery", pr: 11 },
    disposition: "owner", ownerId: record.id, epoch: 1, active: false, publish: "disabled", journal: [] };
}

type Check = { name: string; status?: string; conclusion?: string; startedAt?: string; appId?: number };
type PullRequest = {
  number: number;
  state: string;
  head: string;
  base: string;
  mergeable: string | null;
  mergeStateStatus: string;
  checks: Check[];
  isDraft?: boolean;
  reviewDecision?: string;
  reviews?: Review[];
  reviewRead?: string;
  mergeCommit?: string;
};

type Review = { user: { login: string; type: string }; state: string };
const review = (state: string, login = "reviewer-a", type = "User"): Review => ({ user: { login, type }, state });

const green = (name: string): Check => ({ name, status: "COMPLETED", conclusion: "SUCCESS" });
const pending = (name: string): Check => ({ name, status: "IN_PROGRESS", conclusion: "" });
const red = (name: string): Check => ({ name, status: "COMPLETED", conclusion: "FAILURE" });
const appCheck = (check: Check, appId: number): Check => ({ ...check, appId });
const legacyClassicQuery = "[.protection.required_status_checks | (.contexts[]?, .checks[]?.context)]";
const classicResponse = (args: string[], contexts: string[]) => JSON.stringify(args.at(-1) === legacyClassicQuery
  ? contexts : contexts.map(context => ({ context, app_id: null })));

function dispatchView(pr: PullRequest, baseTip = MAIN_1, hasNextPage = false): string {
  const { state, base, head, isDraft = false, mergeable, mergeStateStatus, reviewDecision = null } = pr;
  return JSON.stringify({ data: { repository: { pullRequest: {
    state, baseRefName: base, baseRef: { target: { oid: baseTip } }, headRefOid: head,
    isDraft, mergeable, mergeStateStatus, reviewDecision,
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: {
      totalCount: pr.checks.length + Number(hasNextPage),
      pageInfo: { hasNextPage },
      nodes: pr.checks.map(({ appId, ...check }) => ({
        __typename: "CheckRun", ...check, startedAt: check.startedAt ?? iso(T0),
        checkSuite: { app: appId === undefined ? null : { databaseId: appId }, workflowRun: null },
      })),
    } } } }] },
  } } } });
}

/** A fake GitHub: pull requests, commits, the base's required contexts, and
    legacy update receipts; any new GitHub branch update is refused. */
function harness(options: { setting?: Partial<MergeOnReviewSetting>; required?: string[]; classicRead?: string; rulesRead?: string; rulesRefusal?: boolean | string; declaredChecks?: string; queuedMerge?: "unreadable" | "open" | "malformed"; mergeMethod?: "squash" | "merge" | "rebase"; methodRefusal?: string; lanes: Pipeline[]; prs: PullRequest[]; tasks?: string[] }) {
  let clock = T0;
  const calls: string[][] = [];
  const logs: string[] = [];
  const pipelines = new Map(options.lanes.map((pipeline) => [pipeline.id, structuredClone(pipeline)]));
  const prs = new Map(options.prs.map((pr) => [pr.number, pr]));
  const prOf = new Map(options.lanes.map((pipeline, index) => [pipeline.id, options.prs[index]!.number]));
  const commits = new Map<string, { parents: string[]; committer?: string; identity?: { name: string; email: string } }>();
  const tasks = new Map((options.tasks ?? []).map((id) => [id, "assigned"]));
  let setting: MergeOnReviewSetting = { enabled: true, changedAt: iso(T0 - 3_600_000), changedBy: "operator", ...options.setting };
  let mergeRefusal: string | ((args: string[]) => string | null) | null = null;
  let failConfirmation = false;
  let afterMutation: ((pipeline: Pipeline) => Promise<void>) | null = null;
  const fail = (stderr: string) => Object.assign(new Error("Command failed: gh"), { stderr });

  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "graphql" && args.some(arg => arg.startsWith("query=query MergeReadiness"))) {
      const number = Number(args.find(arg => arg.startsWith("number="))?.slice(7));
      return dispatchView(prs.get(number)!);
    }
    if (args[0] === "pr" && args[1] === "view") {
      if (failConfirmation) {
        failConfirmation = false;
        if (options.queuedMerge === "malformed") return "{}";
        throw fail("confirmation unavailable");
      }
      const pr = prs.get(Number(args[2]))!;
      return JSON.stringify({
        state: pr.state,
        isDraft: pr.isDraft ?? false,
        headRefOid: pr.head,
        baseRefName: pr.base,
        mergeable: pr.mergeable,
        mergeStateStatus: pr.mergeStateStatus,
        reviewDecision: pr.reviewDecision ?? "",
        mergeCommit: pr.state === "MERGED" ? { oid: pr.mergeCommit ?? "f".repeat(40) } : null,
        mergedAt: pr.state === "MERGED" ? iso(clock) : null,
        statusCheckRollup: pr.checks.map((check) => ({
          __typename: "CheckRun",
          name: check.name,
          status: check.status ?? "COMPLETED",
          conclusion: check.conclusion ?? "SUCCESS",
          startedAt: check.startedAt ?? iso(T0),
          completedAt: "0001-01-01T00:00:00Z",
          workflowName: "ci",
        })),
      });
    }
    if (args[0] === "api" && /\/pulls\/\d+\/reviews/.test(args[1] ?? "")) {
      expect(args).toContain("--paginate");
      expect(args).toContain("--jq");
      const pr = prs.get(Number(/pulls\/(\d+)/.exec(args[1]!)![1]))!;
      if (pr.reviewRead === "refused") throw fail("reviews unavailable");
      return pr.reviewRead ?? (pr.reviews ?? []).map((review) => JSON.stringify({ reviewer: review.user.login, isBot: review.user.type === "Bot", state: review.state })).join("\n");
    }
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/pulls/`)) {
      const pr = prs.get(Number(args[1].split("/").at(-1)))!;
      return JSON.stringify({ base: pr.base, baseTip: MAIN_1, head: pr.head, state: pr.state.toLowerCase() });
    }
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/rules/branches/`)) {
      expect(args.slice(2)).toEqual(["--paginate", "--jq", "@json"]);
      if (options.rulesRefusal) throw fail(typeof options.rulesRefusal === "string" ? options.rulesRefusal : "branch rules unavailable");
      return options.rulesRead ?? "[]";
    }
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/contents/.delegatus/required-checks.json?ref=`)) {
      expect(args.slice(2)).toEqual(["--header", "Accept: application/vnd.github.raw+json"]);
      if (options.declaredChecks === undefined) throw fail("gh: Not Found (HTTP 404)");
      return options.declaredChecks;
    }
    // The default fixture is current with main, including when GitHub has
    // not computed mergeability yet. Protection discovery has its own reply.
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/branches/`) && args.at(-1) === ".commit.sha") return MAIN_1;
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/compare/`) && args.at(-1) === ".merge_base_commit.sha") return MAIN_1;
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/branches/`)) return options.classicRead ?? classicResponse(args, options.required ?? []);
    if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) return "";
    if (args[0] === "repo" && args[1] === "view" && options.methodRefusal) throw fail(options.methodRefusal);
    if (args[0] === "repo" && args[1] === "view") return JSON.stringify(options.mergeMethod === "rebase"
      ? { squashMergeAllowed: false, mergeCommitAllowed: false, rebaseMergeAllowed: true }
      : options.mergeMethod === "merge" ? { squashMergeAllowed: false, mergeCommitAllowed: true, rebaseMergeAllowed: true }
        : { squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true });
    if (args[0] === "api" && args[1] === "-X" && args[2] === "PUT") throw new Error("GitHub update-branch is forbidden");
    if (args[0] === "api" && args[1]?.startsWith(`repos/${REPO}/commits/`)) {
      const sha = args[1].split("/").at(-1)!;
      return JSON.stringify(commits.get(sha) ?? { parents: [], committer: "someone" });
    }
    if (args[0] === "pr" && args[1] === "merge") {
      const pr = prs.get(Number(args[2]))!;
      const refusal = typeof mergeRefusal === "function" ? mergeRefusal(args) : mergeRefusal;
      if (refusal) throw fail(refusal);
      const match = args[args.indexOf("--match-head-commit") + 1];
      if (match !== pr.head) throw fail("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)");
      if (options.queuedMerge === "unreadable" || options.queuedMerge === "malformed") failConfirmation = true;
      else if (!options.queuedMerge) pr.state = "MERGED";
      return "";
    }
    if (args[0] === "pr" && args[1] === "ready") {
      const pr = prs.get(Number(args[2]))!;
      pr.isDraft = args.includes("--undo");
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };

  const writes: Array<{ args: string[]; repository: string }> = [];
  let writeRefusal: string | null = null;
  const ports = {
    log: (line: string) => { logs.push(line); },
    now: () => clock,
    run,
    write: async (args: string[], repository: string, beforeDispatch?: () => void) => {
      beforeDispatch?.();
      writes.push({ args, repository });
      if (writeRefusal) throw new ForgeAppWriteRefused(writeRefusal);
      return run(args);
    },
    loadPipelines: () => [...pipelines.values()].map((pipeline) => deepFreeze(structuredClone(pipeline))),
    mutate: async (id: string, change: (pipeline: Pipeline) => boolean) => {
      const pipeline = pipelines.get(id);
      if (!pipeline) return false;
      const draft = structuredClone(pipeline);
      if (!change(draft)) return false;
      pipelines.set(id, draft);
      if (afterMutation) await afterMutation(draft);
      return true;
    },
    setting: () => setting,
    pullRequestOf: (pipeline: Pipeline) => lanePullRequest(pipeline) ?? (prOf.has(pipeline.id) ? { repository: REPO, number: prOf.get(pipeline.id)! } : null),
    cachedState: () => null,
    finishTask: (taskId: string) => {
      if (!tasks.has(taskId)) return "missing" as const;
      if (tasks.get(taskId) === "done") return "already-done" as const;
      tasks.set(taskId, "done");
      return "moved" as const;
    },
  };

  return {
    calls,
    logs,
    ports,
    prs,
    commits,
    merge: (id: string): PipelineMerge | undefined => pipelines.get(id)?.merge,
    pipeline: (id: string) => pipelines.get(id)!,
    taskStatus: (id: string) => tasks.get(id),
    setSetting: (next: Partial<MergeOnReviewSetting>) => { setting = { ...setting, ...next }; },
    refuseMerges: (message: typeof mergeRefusal) => { mergeRefusal = message; },
    afterMutation: (callback: ((pipeline: Pipeline) => Promise<void>) | null) => { afterMutation = callback; },
    /** Every call that went through the App write seam, and how to refuse them. */
    writes,
    refuseAppWrites: (message: string | null) => { writeRefusal = message; },
    merges: () => calls.filter((args) => args[0] === "pr" && args[1] === "merge"),
    updates: () => calls.filter((args) => args[0] === "api" && args[2] === "PUT"),
    sweep: async () => sweepAutoMerge(ports),
    sweepFinishes: async () => sweepTaskFinishes(ports),
    /** Sweeps once per poll interval until `until` (ms after now), or until `stop`. */
    async run(forMs: number, stop: () => boolean = () => false) {
      const end = clock + forMs;
      while (clock <= end) {
        await sweepAutoMerge(ports);
        if (stop()) return;
        clock += MERGE_POLL_MS;
      }
    },
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
  };
}

const openPr = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({
  number, state: "OPEN", head: HEAD_A, base: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: [green("ci")], ...extra,
});

/** Replay a durable update issued by an older runner; new writes are forbidden. */
function retainedUpdate(h: ReturnType<typeof harness>, head: string, extra: Partial<PullRequest> = {}) {
  const merge = h.merge("L1")!;
  merge.updates.push({ requestedAt: iso(h.now()), head: null });
  Object.assign(merge, { state: "updating", head: null, headSeenAt: null, lastChecks: null, nextReadAt: null });
  Object.assign(h.prs.get(11)!, { head, ...extra });
}

beforeEach(() => {
  resetAutoMergeForTests();
  fs.rmSync(path.join(sandbox, "forge-branch-requirements"), { recursive: true, force: true });
});

describe("GitHub read failure recovery through production ports", () => {
  const timeout = () => Object.assign(new Error("Command failed: gh"), { killed: true, signal: "SIGTERM" });
  const cliError = (stderr: string, code = 1) => Object.assign(new Error("Command failed: gh"), { stderr, code });

  test("a real gh child timeout reaches the persisted reason", async () => {
    const bin = fs.mkdtempSync(path.join(sandbox, "gh-bin-"));
    const executable = path.join(bin, "gh");
    fs.writeFileSync(executable, "#!/usr/bin/env bun\nsetInterval(() => {}, 1000);\n", { mode: 0o700 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
    try {
      const { githubRunner } = await import("../monitor/githubEvidence");
      const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
      const ports = productionAutoMergePorts({ ...h.ports, run: githubRunner(os.tmpdir(), 100, { declared: () => false }) });
      await sweepAutoMerge(ports);
      expect(h.merge("L1")).toMatchObject({ state: "queued", readFailures: 1, reason: "GitHub read timed out: limit 100 ms;" });
      expect(h.writes).toEqual([]);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test.each([
    ["HTTP 401: Bad credentials", "authentication failed", false],
    ["HTTP 403: Resource not accessible by integration", "authentication failed", false],
    ["HTTP 404: Not Found", "not found", false],
    ["HTTP 429: Too Many Requests", "rate limited", true],
    ["HTTP 503: Service Unavailable", "temporarily unavailable", true],
  ] as const)("real gh diagnostics %s ignore command arguments", async (diagnostic, category, transient) => {
    const bin = fs.mkdtempSync(path.join(sandbox, "gh-status-"));
    fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bun\nprocess.stderr.write(${JSON.stringify(diagnostic)}); process.exit(1);\n`, { mode: 0o700 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
    try {
      const { githubRunner } = await import("../monitor/githubEvidence");
      for (const [number, repository] of [[11, REPO], [401, REPO], [429, "acme/timeout"], [503, "acme/authentication"], [404, "acme/429"]] as const) {
        const h = harness({ lanes: [lane("L1")], prs: [openPr(number)] });
        const ports = productionAutoMergePorts({ ...h.ports,
          pullRequestOf: () => ({ repository, number }),
          run: githubRunner(os.tmpdir(), 30_000, { declared: () => false }),
        });
        for (let failure = 1; failure <= 3; failure++) {
          await sweepAutoMerge(ports);
          expect(h.merge("L1")?.reason).toStartWith(`GitHub read ${category}:`);
          if (failure < 3) h.advance(Date.parse(h.merge("L1")!.nextReadAt!) - h.now());
        }
        expect(h.merge("L1")?.state).toBe(transient ? "queued" : "blocked");
        expect(h.merge("L1")?.nextReadAt).toBe(transient ? iso(h.now() + 240_000) : null);
        expect(h.writes).toEqual([]);
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test.each(["clean", "expired check wait", "changed head", "failed review", "red check", "conflict"] as const)("backoff yields to a follower with %s while retries remain paced", async state => {
    const canMerge = state === "clean" || state === "expired check wait";
    const follower = lane("L2");
    const pr = openPr(12);
    if (state === "changed head") pr.head = HEAD_X;
    if (state === "red check") pr.checks = [{ name: "ci", conclusion: "FAILURE" }];
    if (state === "conflict") pr.mergeable = "CONFLICTING";
    const h = harness({ required: ["ci"], lanes: [lane("L1"), follower], prs: [openPr(11), pr] });
    const run = h.ports.run;
    const failureTimes: number[] = [];
    const ports = productionAutoMergePorts({ ...h.ports, run: async args => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "11") {
        failureTimes.push(h.now() - T0);
        throw timeout();
      }
      return run(args);
    } });
    for (let minute = 0; minute <= 30; minute++) {
      await sweepAutoMerge(ports);
      if (minute === 0 && state === "expired check wait") h.merge("L1")!.headSeenAt = iso(T0 - MERGE_WAIT_LIMIT_MS);
      if (minute === 0 && state === "failed review") h.pipeline("L2").runs.find(run => run.stageId === "review")!.attempts[0]!.state = "failed";
      if (minute === 6) {
        expect(h.merge("L2")?.state).toBe(canMerge ? "merged" : "blocked");
        if (state !== "failed review") expect(h.calls.some(args => args[0] === "pr" && args[1] === "view" && args[2] === "12")).toBe(true);
      }
      h.advance(MERGE_POLL_MS);
    }
    expect(failureTimes[0]).toBe(0);
    expect(failureTimes.length).toBeGreaterThanOrEqual(5);
    for (let index = 1; index < failureTimes.length; index++) {
      expect(failureTimes[index]! - failureTimes[index - 1]!).toBeGreaterThanOrEqual(Math.min(600_000, 60_000 * 2 ** (index - 1)));
    }
    expect(h.merge("L1")).toMatchObject({ readFailures: failureTimes.length, reason: expect.stringMatching(/^GitHub read timed out:/) });
    expect(h.merges()).toHaveLength(canMerge ? 1 : 0);
    if (canMerge) expect(h.merges()[0]).toEqual(["pr", "merge", "12", "--repo", REPO, "--squash", "--author-email", fixtureNoreply, "--match-head-commit", HEAD_A]);
  });

  test.each([[10, 1], [12, 1], [20, 1], [21, 2]])("%s failing predecessors cannot starve a healthy follower with %s slots", async (count, slots) => {
    const ids = Array.from({ length: count }, (_, index) => `failed-${String(index).padStart(2, "0")}`);
    const h = harness({ lanes: [...ids.map(id => lane(id)), lane("healthy", { closedAt: T0 })],
      prs: Array.from({ length: count + 1 }, (_, index) => openPr(index + 11)) });
    const failures = new Map<string, number>();
    const ports = productionAutoMergePorts({ ...h.ports, refreshConcurrency: slots, run: async args => {
      if (args[0] === "pr" && args[1] === "view" && Number(args[2]) < count + 11) {
        const previous = failures.get(args[2]!);
        if (previous !== undefined) {
          const record = h.merge(ids[Number(args[2]) - 11]!)!;
          expect(h.now()).toBeGreaterThanOrEqual(Date.parse(record.nextReadAt!));
        }
        failures.set(args[2]!, h.now());
        throw timeout();
      }
      return h.ports.run(args);
    } });
    for (let minute = 0; minute <= 90; minute++) {
      await sweepAutoMerge(ports);
      h.advance(MERGE_POLL_MS);
    }
    expect(h.merge("healthy")?.state).toBe("merged");
    expect(h.merges()).toHaveLength(1);
    expect(h.merges()[0]![2]).toBe(String(count + 11));
    for (const id of ids) expect(h.merge(id)).toMatchObject({ state: "queued", readFailures: expect.any(Number) });
    expect(failures.size).toBe(count);
  });

  test.each(["widgets", "timeout", "rate-limit", "authentication"])("quoted repository %s retains not-found policy", async name => {
    const { githubRunner } = await import("../monitor/githubEvidence");
    const repository = `acme/${name}`;
    const diagnostic = `GraphQL: Could not resolve to a Repository with the name '${repository}'. (repository)`;
    const h = harness({ lanes: [lane("missing")], prs: [openPr(11)] });
    const ports = productionAutoMergePorts({ ...h.ports, pullRequestOf: () => ({ repository, number: 11 }),
      run: githubRunner(os.tmpdir(), 30_000, { declared: () => false, exec: async () => { throw cliError(diagnostic); } }),
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      await sweepAutoMerge(ports);
      expect(h.merge("missing")).toMatchObject({ readFailures: attempt, reason: "GitHub read not found: details withheld for privacy" });
      h.advance(MERGE_POLL_MS);
    }
    expect(h.merge("missing")).toMatchObject({ state: "blocked", nextReadAt: null });
    expect(h.writes).toEqual([]);
  });

  test("the production runner reports its actual default timeout budget", async () => {
    const bin = fs.mkdtempSync(path.join(sandbox, "gh-budget-"));
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh
case " $* " in *" api user "*) printf '%s\\n' '{"id":1042,"login":"fixture-lane","type":"User"}'; exit 0 ;; esac
exec bun -e 'setInterval(() => {}, 1000)'
`, { mode: 0o700 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
    try {
      const h = harness({ lanes: [lane("default-timeout")], prs: [openPr(11)] });
      const ports = productionAutoMergePorts({ ...h.ports });
      ports.run = productionAutoMergePorts({ loadPipelines: h.ports.loadPipelines }).run;
      await sweepAutoMerge(ports);
      expect(h.merge("default-timeout")).toMatchObject({ state: "queued", readFailures: 1,
        reason: "GitHub read timed out: limit 30000 ms;" });
      expect(h.writes).toEqual([]);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 35_000);

  test("a refused App read never falls back to the CLI identity", async () => {
    const { githubRunner } = await import("../monitor/githubEvidence");
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    let cliReads = 0;
    const run = githubRunner(os.tmpdir(), 30_000, {
      declared: () => true,
      asApp: async () => { throw new ForgeAppWriteRefused("Delegatus refused this GitHub write: App credential unavailable"); },
      exec: async () => { cliReads++; throw new Error("forbidden fallback"); },
    });
    await sweepAutoMerge(productionAutoMergePorts({ ...h.ports, run }));
    expect(h.merge("L1")?.reason).toStartWith("GitHub App read refused:");
    expect(cliReads).toBe(0);
    expect(h.writes).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("an existing lower-case merge record reads and merges with the declared App credential", async () => {
    const { githubRunner } = await import("../monitor/githubEvidence");
    const fixture = caseSensitiveAppFixture(fs.mkdtempSync(path.join(sandbox, "app-case-")));
    const declaration = path.join(sandbox, "forge-app-repositories.json");
    fs.writeFileSync(declaration, JSON.stringify([fixture.repository]));
    try {
      const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
      // Persist the scheduling output before resuming it through the App read path.
      await sweepAutoMerge(h.ports);
      const persisted = structuredClone(h.merge("L1"));
      expect(persisted?.repository).toBe(REPO);
      expect(persisted?.state).toBe("waiting-checks");
      let cliReads = 0;
      const asApp = forgeAppWriter(fixture.cwd, 30_000, { source: fixture.source, exec: async (args, env) => {
        expect(env.GH_TOKEN).toBe("fixture");
        expect(env.GITHUB_TOKEN).toBeUndefined();
        return args[0] === "pr" && args[1] === "merge" ? h.ports.write(args, REPO) : h.ports.run(args);
      } });
      const run = githubRunner(fixture.cwd, 30_000, { asApp, exec: async () => { cliReads++; throw new Error("forbidden fallback"); } });
      const ports = productionAutoMergePorts({ ...h.ports, run, write: forgeWriter(run, asApp) });
      h.advance(MERGE_SETTLE_MS);
      await sweepAutoMerge(ports);
      expect(h.merge("L1")).toMatchObject({ state: "merged", repository: REPO, readFailures: 0 });
      expect(h.writes).toEqual([{ repository: REPO, args: ["pr", "merge", "11", "--repo", REPO, "--squash", "--match-head-commit", HEAD_A] }]);
      expect(cliReads).toBe(0);
      expect(fixture.lookups().at(-1)?.at(-1)).toBe(fixture.repository);
    } finally { fs.unlinkSync(declaration); }
  });

  test.each([
    ["HTTP 429", 429, null], ["HTTP 500", 500, null], ["HTTP 503", 503, null],
    ["HTTP 403 primary rate limit", 403, "API rate limit exceeded"],
    ["HTTP 403 secondary rate limit", 403, "You have exceeded a secondary rate limit"],
    ["HTTP 403 permission", 403, "Resource not accessible by integration"],
    ["network", "network", null], ["missing credential", "missing credential", null],
  ] as const)("App installation %s retains paced reads and the App identity", async (_name, cause, message) => {
    const { githubRunner } = await import("../monitor/githubEvidence");
    const directory = fs.mkdtempSync(path.join(sandbox, "app-verification-"));
    const recovered = path.join(directory, "recovered");
    const attempts = path.join(directory, "attempts");
    const helper = path.join(directory, "forge-app-token.mjs");
    fs.writeFileSync(path.join(directory, "bun"), '#!/bin/sh\nexec "$FIXTURE_BUN" "$FIXTURE_HELPER"\n', { mode: 0o700 });
    // A real helper failure crosses the child stderr boundary; no request can
    // reach GitHub or the credential store. Success issues an invented token.
    fs.writeFileSync(helper, `
      import fs from "node:fs";
      import { generateKeyPairSync } from "node:crypto";
      import { mintInstallationToken } from ${JSON.stringify(new URL("../../../bin/forge-app-token.mjs", import.meta.url).href)};
      fs.appendFileSync(${JSON.stringify(attempts)}, "attempt\\n");
      if (fs.existsSync(${JSON.stringify(recovered)})) {
        console.log(JSON.stringify({ token: "fixture", expiresAt: null }));
      } else {
        const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
        try {
          await mintInstallationToken("${REPO}", {
            now: () => ${T0},
            readCredential: async () => ${cause === "missing credential" ? "null" : "JSON.stringify({ id: 7, installation_id: 42, pem })"},
            request: async () => { ${cause === "network" ? 'throw new Error("connection reset")' : `return { status: ${typeof cause === "number" ? cause : 503}, body: ${JSON.stringify(message ? { message } : null)} }`}; },
          });
          throw new Error("fixture unexpectedly minted a token");
        } catch (error) {
          process.stderr.write(error.message);
          process.exitCode = 1;
        }
      }
    `);
    try {
      const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
      let cliReads = 0;
      const asApp = forgeAppWriter(directory, 30_000, {
        source: { ...process.env, HOME: directory, PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
          FIXTURE_BUN: process.execPath, FIXTURE_HELPER: helper, GH_TOKEN: "inherited", GITHUB_TOKEN: "inherited" },
        exec: async (args, env) => {
          expect(env.GH_TOKEN).toBe("fixture");
          expect(env.GITHUB_TOKEN).toBeUndefined();
          return args[0] === "pr" && args[1] === "merge" ? h.ports.write(args, REPO) : h.ports.run(args);
        },
      });
      const run = githubRunner(directory, 30_000, {
        declared: () => true, asApp,
        exec: async () => { cliReads++; throw new Error("forbidden fallback"); },
      });
      const ports = productionAutoMergePorts({ ...h.ports, run, write: forgeWriter(run, asApp, () => true) });
      const permanent = cause === "missing credential" || _name === "HTTP 403 permission";
      for (let failure = 1; failure <= (permanent ? 3 : 4); failure++) {
        await sweepAutoMerge(ports);
        const delay = permanent ? MERGE_POLL_MS : 60_000 * 2 ** (failure - 1);
        expect(structuredClone(h.merge("L1"))).toMatchObject({
          readFailures: failure, state: permanent && failure === 3 ? "blocked" : "queued",
          reason: expect.stringContaining(cause === "missing credential" ? "GitHub App read refused:" : permanent ? "GitHub read authentication failed:"
            : cause === 429 || cause === 403 ? "GitHub read rate limited:" : "GitHub read temporarily unavailable:"),
          nextReadAt: permanent && failure === 3 ? null : iso(h.now() + delay),
        });
        expect(h.writes).toEqual([]);
        expect(cliReads).toBe(0);
        if (permanent && failure === 3) break;
        h.advance(delay - 1);
        await sweepAutoMerge(ports);
        expect(fs.readFileSync(attempts, "utf8").trim().split("\n")).toHaveLength(failure);
        h.advance(1);
      }
      if (permanent) return;
      fs.writeFileSync(recovered, "ready");
      await sweepAutoMerge(ports);
      expect(h.merge("L1")?.readFailures).toBe(0);
      h.advance(MERGE_SETTLE_MS);
      await sweepAutoMerge(ports);
      await sweepAutoMerge(ports);
      expect(h.merge("L1")).toMatchObject({ state: "merged", by: "auto-merge", readFailures: 0 });
      expect(h.writes).toHaveLength(1);
      expect(h.merges()[0]).toContain("--match-head-commit");
      expect(h.merges()[0]).toContain(HEAD_A);
      expect(cliReads).toBe(0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a queued follower keeps its read diagnostic while backoff is pending", async () => {
    const h = harness({ lanes: [lane("L1"), lane("L2")], prs: [openPr(11, { checks: [pending("ci")] }), openPr(12)] });
    const run = h.ports.run;
    const ports = productionAutoMergePorts({ ...h.ports, refreshConcurrency: 2, run: async args => {
      if (args[0] === "pr" && args[2] === "12") throw timeout();
      return run(args);
    } });
    await sweepAutoMerge(ports);
    expect(h.merge("L2")?.reason).toStartWith("GitHub read timed out:");
    await sweepAutoMerge(ports);
    expect(h.merge("L2")?.reason).toStartWith("GitHub read timed out:");
    expect(h.writes).toEqual([]);
  });

  test.each([
    ["timeout", timeout, "GitHub read timed out:", true],
    ["rate limit", () => cliError("HTTP 429: API rate limit exceeded"), "GitHub read rate limited:", true],
    ["auth", () => cliError("HTTP 401: Bad credentials"), "GitHub read authentication failed:", false],
    ["not found", () => cliError("HTTP 404: Not Found"), "GitHub read not found:", false],
    ["exit 2", () => cliError("CLI invocation refused", 2), "GitHub read failed (exit 2): CLI invocation refused", false],
    ["malformed JSON", () => new SyntaxError("Unexpected token in JSON"), "GitHub read invalid response:", false],
    ["App credential", () => new ForgeAppWriteRefused("Delegatus refused this GitHub write: App credential unavailable"), "GitHub App read refused:", false],
  ] as const)("%s retains its cause after three failed reads", async (_name, error, prefix, transient) => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    const { githubRunner } = await import("../monitor/githubEvidence");
    const run = githubRunner(os.tmpdir(), 30_000, { declared: () => false, exec: async () => {
      if (_name === "malformed JSON") return "not-json";
      throw error();
    } });
    const ports = productionAutoMergePorts({ ...h.ports, run });
    for (let failure = 1; failure <= 3; failure++) {
      await sweepAutoMerge(ports);
      expect(h.merge("L1")?.readFailures).toBe(failure);
      expect(h.merge("L1")?.reason?.startsWith(prefix)).toBe(true);
      if (failure < 3) h.advance(Date.parse(h.merge("L1")!.nextReadAt!) - h.now());
    }
    expect(h.merge("L1")?.state).toBe(transient ? "queued" : "blocked");
    expect(h.writes).toEqual([]);
  });

  test.each([1, 6])("recovers after %s timeouts with capped backoff and one merge", async failures => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    const original = h.ports.run;
    let unavailable = true;
    let reads = 0;
    const ports = productionAutoMergePorts({ ...h.ports, run: async args => {
      reads++;
      if (unavailable) throw timeout();
      return original(args);
    } });
    for (let index = 0; index < failures; index++) {
      await sweepAutoMerge(ports);
      expect(h.merge("L1")?.readFailures).toBe(index + 1);
      const delay = Math.min(600_000, 60_000 * 2 ** index);
      expect(Date.parse(h.merge("L1")!.nextReadAt!) - h.now()).toBe(delay);
      h.advance(delay - 1);
      await sweepAutoMerge(ports);
      expect(reads).toBe(index + 1);
      h.advance(1);
    }
    unavailable = false;
    await sweepAutoMerge(ports);
    expect(h.merge("L1")?.readFailures).toBe(0);
    expect(h.merge("L1")?.reason).toBe("waiting for checks to settle");
    h.advance(MERGE_SETTLE_MS);
    await sweepAutoMerge(ports);
    expect(h.merge("L1")).toMatchObject({ state: "merged", by: "auto-merge", readFailures: 0 });
    expect(h.merges()).toHaveLength(1);
    expect(h.merges()[0]).toContain("--match-head-commit");
    expect(h.merges()[0]).toContain(HEAD_A);
  });

  test("a clean reviewed lane recovers after its third transient read failure", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    const ports = productionAutoMergePorts({ ...h.ports, run: async () => { throw timeout(); } });
    for (let n = 0; n < 3; n++) {
      await sweepAutoMerge(ports);
      const due = Date.parse(h.merge("L1")?.nextReadAt ?? "");
      h.advance(Number.isFinite(due) ? due - h.now() : MERGE_POLL_MS);
    }
    ports.run = h.ports.run;
    await sweepAutoMerge(ports);
    h.advance(MERGE_SETTLE_MS);
    await sweepAutoMerge(ports);
    expect(h.merge("L1")).toMatchObject({ state: "merged", readFailures: 0 });
    expect(h.merges()).toHaveLength(1);
  });

  test("an expired checks wait retains the read cause and honors backoff", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("L1")], prs: [openPr(11, { checks: [pending("ci")] })] });
    const original = h.ports.run;
    const ports = productionAutoMergePorts({ ...h.ports });
    await sweepAutoMerge(ports);
    h.advance(MERGE_WAIT_LIMIT_MS);
    let reads = 0;
    ports.run = async () => { reads++; throw timeout(); };
    await sweepAutoMerge(ports);
    expect(h.merge("L1")?.reason).toMatch(/^GitHub read timed out:/);
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    await sweepAutoMerge(ports);
    expect(reads).toBe(1);
    h.advance(MERGE_POLL_MS);
    ports.run = original;
    await sweepAutoMerge(ports);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for ci`, readFailures: 0 });
    expect(h.writes).toEqual([]);
  });
});

test("regression: task finishes continue while the optional post-merge forge read is held", async () => {
  const completed = lane("L1");
  completed.taskIds = ["task-1", "task-2"];
  completed.finishesTaskIds = ["task-1"];
  const h = harness({ lanes: [completed], prs: [openPr(11)], tasks: ["task-1", "task-2"] });
  await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
  expect(h.merge("L1")?.state).toBe("merged");
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const readEntered = new Promise<void>(resolve => { entered = resolve; });
  let reads = 0;
  const run = h.ports.run;
  const ports = { ...h.ports, prepareRead: async () => {}, run: async (args: string[]) => {
    if (args[1]?.endsWith("/commits/main")) {
      reads++; entered(); await held;
      throw new Error("optional forge read unavailable");
    }
    return run(args);
  } };
  const host = globalThis as typeof globalThis & { __llvAutoMergeRunning?: Promise<unknown> | null; __llvIssueDeliveryRunning?: Promise<unknown> | null; __llvPostMergeRunning?: Promise<unknown> | null };
  let recovery: Promise<unknown> | null | undefined;
  try {
    scheduleAutoMerge(ports);
    recovery = host.__llvPostMergeRunning;
    await readEntered;
    await host.__llvAutoMergeRunning;
    expect(h.taskStatus("task-1")).toBe("done");
    h.pipeline("L1").finishesTaskIds!.push("task-2");
    h.advance(60_000);
    scheduleAutoMerge(ports);
    await host.__llvAutoMergeRunning;
    expect(h.taskStatus("task-2")).toBe("done");
    expect(reads).toBe(1);
  } finally {
    release();
    await host.__llvAutoMergeRunning;
    await recovery;
    await host.__llvPostMergeRunning; await host.__llvIssueDeliveryRunning;
  }
  expect(h.pipeline("L1").taskFinishes?.map(finish => finish.taskId)).toEqual(["task-1", "task-2"]);
});

test.each(["ordinary", "watched"] as const)("regression: a held %s read cannot delay recovery enrolled on a later controller tick", async heldKind => {
  const watched = lane("watched");
  watched.merge = { state: "merged", by: "auto-merge", postMergeWatch: true, repository: REPO, prNumber: 12, mergeCommit: HEAD_B,
    recovery: { firstRedAt: iso(T0 - 60 * 60_000), failures: [{ name: "ci", excerpt: "failed" }], fixPipelineId: "fix" } } as PipelineMerge;
  watched.merge.postMergeWatch = false;
  const blocked = lane("ordinary");
  if (heldKind === "watched") blocked.merge = { ...watched.merge, repository: "acme/held", prNumber: 11, mergeCommit: HEAD_C, postMergeWatch: true };
  const h = harness({ lanes: [blocked, watched], prs: [openPr(11), openPr(12, { state: "MERGED" })], required: ["ci"] });
  let release!: () => void; let entered!: () => void; let recorded!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const readEntered = new Promise<void>(resolve => { entered = resolve; });
  const revertRecorded = new Promise<void>(resolve => { recorded = resolve; });
  let recoveryReads = 0; let revertWrites = 0;
  const ports = { ...h.ports, prepareRead: async () => {},
    run: async (args: string[]) => {
      if ((heldKind === "ordinary" && args[0] === "pr" && args[1] === "view" && args[2] === "11") || args[1]?.endsWith("repos/acme/held/commits/main")) {
        entered(); await held; throw new Error("held forge read unavailable");
      }
      if (args[1]?.startsWith("repos/acme/held/branches/")) return classicResponse(args, ["ci"]);
      if (args[1]?.startsWith("repos/acme/held/rules/")) return "[]";
      if (args[1]?.endsWith("/commits/main")) { recoveryReads++; return JSON.stringify({ sha: HEAD_B }); }
      if (args[1]?.includes("check-runs")) return JSON.stringify({ name: "ci", status: "completed", conclusion: "failure", completed_at: iso(T0) });
      if (args[1]?.includes("/status")) return "";
      if (args[1]?.includes("pulls?")) return "";
      if (args[1]?.endsWith("/pulls/12")) return JSON.stringify({ node_id: "PR_fixture" });
      return h.ports.run(args);
    },
    write: async () => { revertWrites++; return JSON.stringify({ data: { revertPullRequest: { revertPullRequest: { number: 13 } } } }); },
    mutate: async (id: string, change: (pipeline: Pipeline) => boolean) => {
      const changed = await h.ports.mutate(id, change);
      if (h.merge("watched")?.recovery?.revertPr) recorded();
      return changed;
    },
  };
  const host = globalThis as typeof globalThis & { __llvAutoMergeRunning?: Promise<unknown> | null; __llvIssueDeliveryRunning?: Promise<unknown> | null; __llvPostMergeRunning?: Promise<unknown> | null };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let firstRecovery: Promise<unknown> | null | undefined;
  try {
    scheduleAutoMerge(ports);
    firstRecovery = host.__llvPostMergeRunning;
    await readEntered;
    h.pipeline("watched").merge!.postMergeWatch = true;
    h.advance(60_000);
    scheduleAutoMerge(ports);
    await Promise.race([revertRecorded, new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("watched recovery waited for an unrelated forge read")), 2000);
    })]);
    expect(recoveryReads).toBe(2);
    expect(revertWrites).toBe(1);
    const { postMergeSeatSignals } = await import("./postMerge");
    expect(postMergeSeatSignals([h.pipeline("watched")], "repo-fixture")).toHaveLength(1);
  } finally {
    clearTimeout(deadline); release();
    await firstRecovery;
    await host.__llvAutoMergeRunning;
    await host.__llvPostMergeRunning; await host.__llvIssueDeliveryRunning;
  }
});

test.each([
  ["before-write", "success"], ["credential-mint", "success"], ["in-flight", "success"],
  ["in-flight", "refused"], ["in-flight", "lost-reply"],
] as const)("operator rejection at merge reconciles the actual effect: %s / %s", async (phase, outcome) => {
  const { admitProactiveTask, decideProactiveTask, proactiveDecisionToken } = await import("@/lib/tasks/proactive");
  const { candidate, context, authority, NOW } = await import("@/lib/tasks/proactive.fixture");
  const project = `atlas-merge-${phase}-${outcome}`;
  const { task } = await admitProactiveTask({ ...candidate(`merge-${phase}`), project }, { ...context(), project }, undefined, authority());
  const completed = lane("proactive-merge");
  completed.taskIds = [task.id];
  const h = harness({ lanes: [completed], prs: [openPr(11)] });
  if (outcome === "refused") h.refuseMerges("fixture merge refused");
  await h.sweep();
  expect(h.writes).toEqual([]);
  await decideProactiveTask(task.id, "adopt", "operator", proactiveDecisionToken(task), undefined, () => new Date(NOW).toISOString());
  let rejected = false;
  const reject = async () => {
    if (rejected) return;
    await decideProactiveTask(task.id, "reject", "operator", proactiveDecisionToken(task));
    rejected = true;
  };
  if (phase === "before-write") h.afterMutation(async pipeline => { if (pipeline.merge?.state === "merging") await reject(); });
  else {
    const actualWrite = h.ports.write;
    h.ports.write = forgeWriter(h.ports.run, forgeAppWriter(sandbox, 1_000, {
      source: { HOME: sandbox, NODE_ENV: "test" },
      tokens: new ForgeAppTokenSource(async () => {
        if (phase === "credential-mint") await reject();
        return { token: "fixture", expiresAt: null };
      }),
      exec: async args => {
        // exec is the real dispatch seam: rejection here follows write start.
        if (phase === "in-flight") await reject();
        const reply = await actualWrite(args, REPO);
        if (outcome === "lost-reply") throw new Error("fixture merge acknowledgement was lost");
        return reply;
      },
    }), () => true);
  }
  await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 3);
  expect(rejected).toBe(true);
  if (phase !== "in-flight") {
    expect(h.writes).toEqual([]);
    expect(h.merge(completed.id)).toMatchObject({ state: "blocked", reason: expect.stringContaining("rejected") });
  } else {
    expect(h.merges()).toHaveLength(1);
    expect(h.merge(completed.id)).toMatchObject(outcome === "refused"
      ? { state: "blocked", reason: expect.stringContaining("fixture merge refused") }
      : { state: "merged", by: "auto-merge" });
  }
});

test("proactive scope approval cannot count as the implementation's result review", () => {
  const record = lane("proactive-scope-only");
  record.stages.reverse();
  record.stages[0]!.next = "build";
  record.stages[1]!.next = null;
  record.proactiveTaskIds = ["proactive-outcome"];
  expect(mergeEligible(record)).toBe(false);
  delete record.proactiveTaskIds;
  expect(mergeEligible(record)).toBe(true);
});

test.each([false, true])("an unconfirmed proactive merge survives restart and only reconciles its receipt (revoked: %s)", async revoked => {
  const { admitProactiveTask, decideProactiveTask, proactiveDecisionToken } = await import("@/lib/tasks/proactive");
  const { candidate, context, authority } = await import("@/lib/tasks/proactive.fixture");
  const { buildPipeline, savePipelines, findPipelineRecord, isStoredPipeline } = await import("@/lib/pipelines/store");
  const project = `unconfirmed-merge-${revoked}`;
  const { task } = await admitProactiveTask({ ...candidate("unconfirmed-merge"), project }, { ...context(), project }, undefined, authority());
  await decideProactiveTask(task.id, "adopt", "operator", proactiveDecisionToken(task));
  const completed = lane(`unconfirmed-${revoked}`);
  completed.taskIds = [task.id]; completed.proactiveTaskIds = [task.id];
  // Receipt recovery begins after result review of this exact head.
  completed.stages[1]!.role = { roleId: "reviewer" };
  const { resolvePipelineRole, pipelineRoleLookup } = await import("@/lib/pipelines/roles");
  const reviewer = resolvePipelineRole(completed.stages[1]!, "run", pipelineRoleLookup, project);
  if (!reviewer.role) throw new Error(reviewer.error);
  completed.stages[1]!.effectiveRole = reviewer.role;
  completed.runs[1]!.attempts[0]!.effectiveRole = reviewer.role;
  completed.runs[1]!.attempts[0]!.reviewHeadSha = HEAD_A;
  const h = harness({ lanes: [completed], prs: [openPr(11)] });
  const run = h.ports.run;
  const write = h.ports.write;
  let began = false;
  h.ports.run = async args => {
    if (began && args[0] === "pr" && args[1] === "view") throw new Error("fixture receipt unavailable");
    return run(args);
  };
  h.ports.write = async (args, repository, beforeDispatch) => {
    const result = await write(args, repository, beforeDispatch);
    began = true;
    if (revoked) await decideProactiveTask(task.id, "reject", "operator", proactiveDecisionToken(task));
    throw new Error(`fixture acknowledgement lost after ${result.length} response bytes`);
  };
  await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 3);
  expect(h.merges()).toHaveLength(1);
  expect(h.merge(completed.id)).toMatchObject({ state: "blocked", effectUncertain: true });
  const stored = buildPipeline({ id: completed.id, task: completed.task, taskIds: completed.taskIds, project,
    repoDir: "/repo", stages: completed.stages, srcPath: null, srcConversationId: null, now: iso(T0) });
  stored.state = "completed"; stored.cursor = null; stored.closedAt = iso(T0);
  stored.lastPassedCommit = HEAD_A; stored.proactiveTaskIds = [task.id]; stored.merge = h.merge(completed.id);
  expect(isStoredPipeline({ ...stored, merge: { ...stored.merge, effectUncertain: "invalid" } })).toBe(false);
  savePipelines([stored]);
  const child = Bun.spawn([process.execPath, path.join(process.cwd(), "src/lib/tasks/proactive.fixture.ts"), "unused", stored.id, "pipeline-record"],
    { env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  let decoded: Pipeline;
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(err);
    decoded = JSON.parse(out.split("RESULT ")[1]!);
    expect(decoded.merge).toEqual(findPipelineRecord(stored.id)!.merge);
    expect(decoded.merge?.effectUncertain).toBe(true);
  } finally { if (child.exitCode === null) child.kill(); await child.exited; }
  const recovered = harness({ lanes: [{ ...completed, merge: decoded!.merge }, lane("accepted-merge", { closedAt: T0 + 1_000 })],
    prs: [openPr(11), openPr(12)] });
  let receipt: "OPEN" | "MERGED" | "unreadable" = "OPEN";
  let receiptReads = 0;
  const read = recovered.ports.run;
  recovered.ports.run = async args => {
    if (args[0] === "pr" && args[1] === "view" && args[2] === "11") {
      receiptReads++;
      if (receipt === "unreadable") throw new Error("fixture receipt unavailable");
      return harness({ lanes: [], prs: [openPr(11, { state: receipt })] }).ports.run(args);
    }
    return read(args);
  };
  recovered.advance(MERGE_SETTLE_MS + MERGE_POLL_MS * 5);
  await recovered.sweep();
  expect(recovered.merges()).toHaveLength(0);
  expect(recovered.merge(completed.id)).toMatchObject({ state: "blocked", effectUncertain: true });
  // A retry may requeue the row between the inventory read and queue assembly.
  // Its unconfirmed receipt keeps custody without occupying accepted work's slot.
  const readRows = recovered.ports.loadPipelines;
  let snapshots = 0;
  recovered.ports.loadPipelines = () => {
    if (++snapshots === 2) {
      const retry = recovered.pipeline(completed.id).merge!;
      retry.state = "queued"; retry.attempts++; retry.reason = null; retry.blockedAt = null;
      retry.readFailures = 0; retry.nextReadAt = null; retry.head = null; retry.headSeenAt = null;
      retry.lastChecks = null; retry.updatedAt = iso(recovered.now() + 1);
    }
    return readRows();
  };
  recovered.advance(MERGE_SETTLE_MS + MERGE_POLL_MS);
  try { await recovered.sweep(); } finally { recovered.ports.loadPipelines = readRows; }
  expect(recovered.merges().filter(args => args[2] === "12")).toHaveLength(1);
  expect(recovered.merges().filter(args => args[2] === "11")).toHaveLength(0);
  receipt = "unreadable"; recovered.advance(MERGE_WAIT_LIMIT_MS + MERGE_POLL_MS);
  // Retry cleared the head clock. Missing proof must remain paced past the
  // ordinary read-failure cap as well as a retained head's wait deadline.
  for (let failure = 1; failure <= 3; failure++) {
    await recovered.sweep();
    expect(recovered.merge(completed.id)).toMatchObject({ state: "blocked", effectUncertain: true, readFailures: failure });
    expect(Date.parse(recovered.merge(completed.id)!.nextReadAt!)).toBe(recovered.now() + MERGE_POLL_MS);
    recovered.advance(MERGE_POLL_MS);
  }
  recovered.pipeline(completed.id).merge!.headSeenAt = iso(recovered.now() - MERGE_WAIT_LIMIT_MS);
  await recovered.sweep();
  expect(Date.parse(recovered.merge(completed.id)!.nextReadAt!)).toBe(recovered.now() + MERGE_POLL_MS);
  const calls = receiptReads;
  await recovered.sweep();
  expect(receiptReads).toBe(calls);
  receipt = "MERGED"; recovered.advance(MERGE_POLL_MS);
  await recovered.sweep();
  expect(recovered.merge(completed.id)).toMatchObject({ state: "merged", by: "auto-merge" });
  expect(recovered.merge(completed.id)?.effectUncertain).toBeUndefined();
  expect(recovered.merges().filter(args => args[2] === "11")).toHaveLength(0);
  savePipelines([{ ...stored, merge: recovered.merge(completed.id) }]);
  expect(findPipelineRecord(stored.id)?.merge?.effectUncertain).toBeUndefined();
});

describe("outstanding human reviews (#2866)", () => {
  test.each(["CLEAN", "HAS_HOOKS", "UNSTABLE", "BLOCKED", "BEHIND", "DIRTY", "UNKNOWN", "DRAFT"])("CHANGES_REQUESTED blocks in %s", async (mergeStateStatus) => {
    const h = harness({ required: ["ci"], lanes: [lane("L1")], prs: [openPr(11, { mergeStateStatus, reviewDecision: "CHANGES_REQUESTED" })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: "a reviewer requested changes" });
    expect(h.writes).toEqual([]);
  });

  test("an empty reviewDecision still blocks on a human change request", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { reviews: [review("CHANGES_REQUESTED")] })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: "a reviewer requested changes" });
    expect(h.writes).toEqual([]);
  });

  test("a comment or another reviewer's approval does not clear a human change request", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { reviews: [review("CHANGES_REQUESTED"), review("COMMENTED"), review("APPROVED", "reviewer-b")] })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")?.reason).toBe("a reviewer requested changes");
    expect(h.writes).toEqual([]);
  });

  test.each(["APPROVED", "DISMISSED"])("the same reviewer's later %s clears the request across review pages", async (state) => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, {
      reviews: [review("CHANGES_REQUESTED"), review(state)],
    })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")?.state).toBe("merged");
    expect(h.merges()).toHaveLength(1);
  });

  test.each(["", "CHANGES_REQUESTED"])("bot and agent change requests do not block (decision %s)", async (reviewDecision) => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { reviewDecision,
      reviews: [review("CHANGES_REQUESTED", "review-agent", "Bot"), review("CHANGES_REQUESTED", "review-agent[bot]")],
    })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")?.state).toBe("merged");
  });

  test("COMMENTED and PENDING reviews alone do not block", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { reviews: [review("COMMENTED"), review("PENDING")] })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")?.state).toBe("merged");
  });

  test.each(["refused", "{}", "[[{}]]"])("an unreadable review history (%s) never authorizes a merge", async (reviewRead) => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { reviewRead })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: expect.stringMatching(/^GitHub read /) });
    expect(h.writes).toEqual([]);
  });

  test("REVIEW_REQUIRED keeps the branch-protection reason", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("L1")?.reason).toBe(MERGE_REASONS.reviewRequired);
  });
});

describe("merge runner (#2187 §4.3-§4.4)", () => {
  test.each([true, false])("a final visual pass leaves a draft's task open until merge (automatic merging %s)", async enabled => {
    const record = lane("visual-pass");
    record.taskIds = ["task-1"];
    record.finishesTaskIds = ["task-1"];
    record.baseBranch = "main";
    record.baseRef = MAIN_1;
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    const visual = record.stages[1]!;
    visual.id = "visual";
    record.stages[0]!.next = visual.id;
    record.runs[1]!.stageId = visual.id;
    visual.effectiveRole = { ...visual.effectiveRole, roleId: "visual-critic" };
    const passed = record.runs[1]!.attempts[0]!;
    passed.effectiveRole = visual.effectiveRole;
    passed.reviewHeadSha = HEAD_A;
    const pr = openPr(11, { isDraft: true, checks: [red("ci")] });
    const h = harness({ setting: { enabled }, required: ["ci"], lanes: [record], prs: [pr], tasks: record.taskIds });
    await h.sweep();
    await h.sweepFinishes();
    expect(pr.isDraft).toBe(true);
    expect(h.merges()).toHaveLength(0);
    expect(h.taskStatus("task-1")).toBe("assigned");
    expect(h.pipeline(record.id).taskFinishes).toBeUndefined();

    pr.checks = [green("ci")];
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    await h.sweepFinishes();
    expect(pr.isDraft).toBe(false);
    expect(h.taskStatus("task-1")).toBe("assigned");
    if (enabled) {
      await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
      expect(h.merge(record.id)?.state).toBe("merged");
      await h.sweepFinishes();
    } else {
      expect(h.merges()).toHaveLength(0);
      await sweepTaskFinishes({ ...h.ports, cachedState: () => "merged" });
    }
    expect(h.taskStatus("task-1")).toBe("done");
    expect(h.pipeline(record.id).taskFinishes).toMatchObject([{ taskId: "task-1", outcome: "moved" }]);
  });

  test("a completed writable review queues, merges after green checks, then finishes its task", async () => {
    const completed = lane("L1");
    completed.taskIds = ["task-1"];
    completed.finishesTaskIds = ["task-1"];
    completed.stages[1]!.access = "read-write";
    completed.stages[1]!.effectiveRole = BUILDER as Pipeline["stages"][number]["effectiveRole"];
    completed.runs[1]!.attempts[0]!.effectiveRole = BUILDER as Pipeline["runs"][number]["attempts"][number]["effectiveRole"];
    completed.delivery = completedDelivery(completed);
    completed.runs[1]!.attempts[0]!.report = { provenance: { pullRequest: { number: 11 } } } as Pipeline["runs"][number]["attempts"][number]["report"];
    expect(lanePullRequest(completed)).toEqual({ repository: REPO, number: 11 });
    const h = harness({ lanes: [completed], prs: [openPr(11)], tasks: ["task-1"] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    await h.sweepFinishes();
    expect(h.merge("L1")).toMatchObject({ state: "merged", prNumber: 11 });
    expect(h.taskStatus("task-1")).toBe("done");
    expect(h.pipeline("L1").taskFinishes).toMatchObject([{ taskId: "task-1", outcome: "moved" }]);
  });

  test.each([false, true])("a draft with terminal local output recovers when checks pass (legacy chain %j)", async legacy => {
    const record = lane("draft-output", { head: HEAD_B });
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    record.stages[1]!.outputs = ["docs/critique.md"];
    record.runs[1]!.attempts[0]!.outputBaseHead = HEAD_A;
    record.runs[1]!.attempts[0]!.completedAt = record.closedAt;
    const h = harness({ required: ["ci"], lanes: [record], prs: [openPr(11, { head: HEAD_A, isDraft: true, checks: [pending("ci")] })] });
    await h.sweep();
    expect(h.merge(record.id)).toMatchObject({ state: "blocked", reviewedHead: HEAD_B });
    expect(h.prs.get(11)!.isDraft).toBe(true);
    if (legacy) h.pipeline(record.id).merge!.chain = [HEAD_B];
    h.prs.get(11)!.checks = [green("ci")];
    h.advance(MERGE_POLL_MS);
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merge(record.id)).toMatchObject({ state: "merged", chain: [HEAD_A], reviewedHead: HEAD_B });
    expect(h.writes.filter(write => write.args[1] === "ready")).toHaveLength(1);
    expect(h.merges()).toHaveLength(1);
  });

  test("a terminal read-only declared output keeps the reported PR head for merging", async () => {
    const completed = lane("L1", { head: HEAD_B });
    completed.baseBranch = "main";
    completed.delivery = completedDelivery(completed);
    completed.stages.push({ id: "critique", kind: "run", prompt: "critique", next: null, outputs: ["docs/critique.md"], onFail: { to: "build", maxRounds: 2 }, effectiveRole: REVIEWER } as Pipeline["stages"][number]);
    completed.runs.push({ stageId: "critique", attempts: [{ n: 1, state: "passed", completedAt: completed.closedAt, effectiveRole: REVIEWER, report: { provenance: { head: HEAD_A } } }] } as unknown as Pipeline["runs"][number]);
    const h = harness({ required: ["ci"], lanes: [completed], prs: [openPr(11, { head: HEAD_A })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merge("L1")).toMatchObject({ state: "merged", reviewedHead: HEAD_B, chain: [HEAD_A] });
    expect(h.merges()).toHaveLength(1);
    const pushed = harness({ required: ["ci"], lanes: [completed], prs: [openPr(11, { head: HEAD_B })] });
    await pushed.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => pushed.merges().length > 0);
    expect(pushed.merge("L1")).toMatchObject({ state: "merged", chain: [HEAD_B] });
    completed.publishedCommit = HEAD_A;
    const publishedProducer = harness({ required: ["ci"], lanes: [completed], prs: [openPr(11, { head: HEAD_A })] });
    await publishedProducer.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => publishedProducer.merges().length > 0);
    expect(publishedProducer.merge("L1")).toMatchObject({ state: "merged", chain: [HEAD_A] });
    const changed = harness({ required: ["ci"], lanes: [completed], prs: [openPr(11, { head: HEAD_X })] });
    await changed.sweep();
    // The ready PR stays ready; the merge step names the foreign head.
    expect(changed.prs.get(11)!.isDraft ?? false).toBe(false);
    expect(changed.merge("L1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
  });

  test("a completed fail, writable fix, pass lane names an ancestor PR head as behind", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "llv-merge-fix-ancestor-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    try {
      git("init", "--initial-branch=main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture");
      fs.writeFileSync(path.join(repo, "work.txt"), "build\n");
      git("add", "work.txt");
      git("commit", "-m", "build");
      const oldHead = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "work.txt"), "fix\n");
      git("add", "work.txt");
      git("commit", "-m", "fix");
      const reviewedHead = git("rev-parse", "HEAD");
      const completed = lane("L1", { head: reviewedHead, reviews: [
        { n: 1, state: "failed" }, { n: 2, state: "passed" },
      ] });
      completed.repoDir = repo;
      completed.stages.push({ id: "review-fix", kind: "run", prompt: "fix", next: "review", effectiveRole: BUILDER } as Pipeline["stages"][number]);
      completed.runs.push({ stageId: "review-fix", attempts: [{ n: 1, state: "passed", effectiveRole: BUILDER,
        report: { provenance: { head: reviewedHead } } }] } as unknown as Pipeline["runs"][number]);
      const reviews = completed.runs.find((run) => run.stageId === "review")!.attempts;
      reviews[0]!.report = { provenance: { head: oldHead } } as typeof reviews[0]["report"];
      reviews[1]!.report = { provenance: { head: reviewedHead } } as typeof reviews[1]["report"];
      const h = harness({ lanes: [completed], prs: [openPr(11, { head: oldHead })] });
      await h.sweep();
      expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: `PR head is behind the reviewed head ${reviewedHead}` });
      expect(h.merges()).toHaveLength(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test.each(["queued", "PR read", "reviews read", "protection read", "method read", "credentials", "exact"] as const)(
    "F2: queued review proof is revalidated after %s", async boundary => {
      const completed = lane("queued-proof", { head: HEAD_B });
      completed.taskIds = ["queued-task"];
      completed.finishesTaskIds = ["queued-task"];
      completed.runs[1]!.attempts[0]!.reviewHeadSha = HEAD_B;
      const h = harness({ lanes: [completed], prs: [openPr(11, { head: HEAD_B })], tasks: ["queued-task"] });
      await h.sweep();
      // Replay the queued record as an older process would have persisted it.
      Object.assign(h.pipeline(completed.id), JSON.parse(JSON.stringify(h.pipeline(completed.id))));
      const mismatch = () => { h.pipeline(completed.id).runs[1]!.attempts[0]!.reviewHeadSha = HEAD_A; };
      if (boundary === "queued") mismatch();
      const run = h.ports.run;
      let injected = boundary === "queued";
      h.ports.run = async args => {
        const result = await run(args);
        const match = boundary === "PR read" && args[0] === "pr" && args[1] === "view"
          || boundary === "reviews read" && args[1]?.includes("/reviews")
          || boundary === "protection read" && args[1]?.includes("/branches/")
          || boundary === "method read" && args[0] === "repo";
        if (match && !injected) { mismatch(); injected = true; }
        return result;
      };
      const write = h.ports.write;
      h.ports.write = async (args, repository, beforeDispatch) => {
        await Promise.resolve();
        if (boundary === "credentials") { mismatch(); injected = true; }
        return write(args, repository, beforeDispatch);
      };
      resetAutoMergeForTests();
      await h.run(3 * MERGE_SETTLE_MS);
      await h.sweepFinishes();
      expect(injected, JSON.stringify(h.calls)).toBe(boundary !== "exact");
      expect(h.writes).toHaveLength(boundary === "exact" ? 1 : 0);
      expect(h.merges()).toHaveLength(boundary === "exact" ? 1 : 0);
      expect(h.taskStatus("queued-task")).toBe(boundary === "exact" ? "done" : "assigned");
      if (boundary !== "exact") expect(h.merge(completed.id)?.reason).toContain("review evidence does not bind the published commit");
    });

  test("behind-head reason uses the latest executed review when declaration order differs", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "llv-merge-review-order-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    try {
      git("init", "--initial-branch=main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture");
      fs.writeFileSync(path.join(repo, "work.txt"), "reviewed by pre-review\n");
      git("add", "work.txt");
      git("commit", "-m", "build");
      const preReviewHead = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "work.txt"), "reviewed by final-review\n");
      git("commit", "-am", "apply fixes");
      const finalReviewHead = git("rev-parse", "HEAD");

      const stages = [
        { id: "build", kind: "run", prompt: "build", next: "pre-review", onFail: null, effectiveRole: BUILDER },
        { id: "final-review", kind: "run", prompt: "review", next: null, onFail: { to: "apply", maxRounds: 1 }, effectiveRole: REVIEWER },
        { id: "pre-review", kind: "run", prompt: "review", next: "apply", onFail: { to: "apply", maxRounds: 1 }, effectiveRole: REVIEWER },
        { id: "apply", kind: "run", prompt: "apply fixes", next: "final-review", onFail: null, effectiveRole: BUILDER },
      ] as Pipeline["stages"];
      expect(pipelineGraphError(stages)).toBeNull();

      const completed = lane("L1", { head: finalReviewHead });
      completed.repoDir = repo;
      completed.stages = stages;
      completed.runs = [
        { stageId: "build", attempts: [{ n: 1, state: "passed", completedAt: iso(T0 - 4_000), effectiveRole: BUILDER }] },
        { stageId: "final-review", attempts: [{ n: 1, state: "passed", completedAt: iso(T0 - 1_000), reviewHeadSha: finalReviewHead, effectiveRole: REVIEWER,
          report: { provenance: { head: finalReviewHead } } }] },
        { stageId: "pre-review", attempts: [{ n: 1, state: "passed", completedAt: iso(T0 - 3_000), reviewHeadSha: preReviewHead, effectiveRole: REVIEWER,
          report: { provenance: { head: preReviewHead } } }] },
        { stageId: "apply", attempts: [{ n: 1, state: "passed", completedAt: iso(T0 - 2_000), effectiveRole: BUILDER }] },
      ] as unknown as Pipeline["runs"];

      const h = harness({ lanes: [completed], prs: [openPr(11, { head: preReviewHead })] });
      await h.sweep();
      expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: `PR head is behind the reviewed head ${finalReviewHead}` });
      expect(h.merges()).toHaveLength(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an explicit review SHA wins over completion time after local declared output", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "llv-merge-reviewed-output-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    try {
      git("init", "--initial-branch=main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture");
      fs.writeFileSync(path.join(repo, "work.txt"), "PR base\n");
      git("add", "work.txt");
      git("commit", "-m", "PR base");
      const prHead = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "work.txt"), "reviewed fix\n");
      git("commit", "-am", "reviewed fix");
      const reviewedHead = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "work.txt"), "local output\n");
      git("commit", "-am", "local output");
      const completed = lane("L1", { head: git("rev-parse", "HEAD") });
      completed.repoDir = repo;
      completed.delivery = completedDelivery(completed);
      completed.runs[1]!.attempts[0]!.reviewHeadSha = reviewedHead;
      completed.runs[1]!.attempts[0]!.completedAt = completed.closedAt;
      completed.runs[1]!.attempts[0]!.report = { provenance: { head: reviewedHead } } as typeof completed.runs[1]["attempts"][number]["report"];
      completed.stages[1]!.next = "output";
      completed.stages.push({ id: "output", kind: "run", prompt: "write output", next: null, outputs: ["result.md"], effectiveRole: REVIEWER } as Pipeline["stages"][number]);
      completed.runs.push({ stageId: "output", attempts: [{ n: 1, state: "passed", completedAt: completed.closedAt,
        outputBaseHead: reviewedHead, effectiveRole: REVIEWER, report: { provenance: { head: reviewedHead } } }] } as unknown as Pipeline["runs"][number]);
      const behind = harness({ lanes: [completed], prs: [openPr(11, { head: prHead })] });
      await behind.sweep();
      expect(behind.merge("L1")).toMatchObject({ state: "blocked", reason: `PR head is behind the reviewed head ${reviewedHead}` });

      const outputBase = harness({ lanes: [completed], prs: [openPr(11, { head: reviewedHead })] });
      await outputBase.sweep();
      expect(outputBase.merge("L1")).toMatchObject({ chain: [reviewedHead] });
      expect(outputBase.merge("L1")?.state).not.toBe("blocked");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a divergent failed-attempt SHA is not reported as behind the reviewed head", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "llv-merge-divergent-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    try {
      git("init", "--initial-branch=main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture");
      fs.writeFileSync(path.join(repo, "work.txt"), "base\n");
      git("add", "work.txt");
      git("commit", "-m", "base");
      const base = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "work.txt"), "rejected attempt\n");
      git("commit", "-am", "rejected attempt");
      const rejectedHead = git("rev-parse", "HEAD");
      git("reset", "--hard", base);
      fs.writeFileSync(path.join(repo, "work.txt"), "accepted retry\n");
      git("commit", "-am", "accepted retry");
      const reviewedHead = git("rev-parse", "HEAD");
      const completed = lane("L1", { head: reviewedHead, builds: [{ n: 1, state: "failed" }],
        reviews: [{ n: 1, state: "passed" }] });
      completed.repoDir = repo;
      completed.runs[0]!.attempts[0]!.report = { provenance: { head: rejectedHead } } as typeof completed.runs[0]["attempts"][number]["report"];
      completed.runs[1]!.attempts[0]!.report = { provenance: { head: reviewedHead } } as typeof completed.runs[1]["attempts"][number]["report"];
      const h = harness({ lanes: [completed], prs: [openPr(11, { head: rejectedHead })] });
      await h.sweep();
      expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a local reviewed descendant identifies a behind PR without stage reports", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "llv-merge-ancestor-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    try {
      git("init", "--initial-branch=main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture");
      fs.writeFileSync(path.join(repo, "work.txt"), "build\n");
      git("add", "work.txt");
      git("commit", "-m", "build");
      const oldHead = git("rev-parse", "HEAD");
      fs.writeFileSync(path.join(repo, "work.txt"), "fix\n");
      git("add", "work.txt");
      git("commit", "-m", "fix");
      const reviewedHead = git("rev-parse", "HEAD");
      const completed = lane("L1", { head: reviewedHead });
      completed.repoDir = repo;
      completed.runs[1]!.attempts[0]!.completedAt = completed.closedAt;
      const h = harness({ lanes: [completed], prs: [openPr(11, { head: oldHead })] });
      await h.sweep();
      expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: `PR head is behind the reviewed head ${reviewedHead}` });

      const unreviewed = lane("L2", { head: reviewedHead, reviews: [{ n: 1, state: "failed", budgetSpent: true }] });
      unreviewed.repoDir = repo;
      unreviewed.stages[1]!.onFail = { to: "review-fix", maxRounds: 1 };
      unreviewed.stages.push({ id: "review-fix", kind: "run", prompt: "fix", next: "review", effectiveRole: BUILDER } as Pipeline["stages"][number]);
      unreviewed.runs.push({ stageId: "review-fix", attempts: [{ n: 1, state: "passed", effectiveRole: BUILDER,
        activatedBy: { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true } }] } as unknown as Pipeline["runs"][number]);
      const earlierReview = harness({ lanes: [unreviewed], prs: [openPr(11, { head: oldHead })] });
      await earlierReview.sweep();
      expect(earlierReview.merge("L2")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
      expect(earlierReview.merges()).toEqual([]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("an undeclared repository merges with the owner noreply and head match after green checks settle", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS - MERGE_POLL_MS);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toEqual([["pr", "merge", "11", "--repo", REPO, "--squash", "--author-email", fixtureNoreply, "--match-head-commit", HEAD_A]]);
    const merge = h.merge("L1")!;
    expect(merge).toMatchObject({ state: "merged", by: "auto-merge", mergedHead: HEAD_A, method: "squash", prNumber: 11 });
    expect(merge.mergeCommit).toBe("f".repeat(40));
    expect(merge.chain).toEqual([HEAD_A]);
  });

  test("merge commits bind the owner noreply author email and rebase-only repositories refuse dispatch", async () => {
    const mergeCommit = harness({ mergeMethod: "merge", lanes: [lane("merge-commit")], prs: [openPr(11)] });
    await mergeCommit.run(MERGE_SETTLE_MS * 3, () => mergeCommit.merges().length > 0);
    expect(mergeCommit.merges()[0]).toContain(fixtureNoreply);
    expect(mergeCommit.merges()[0]).toContain("--author-email");

    resetAutoMergeForTests();
    const rebaseOnly = harness({ mergeMethod: "rebase", lanes: [lane("rebase-only")], prs: [openPr(12)] });
    await rebaseOnly.run(MERGE_SETTLE_MS * 3);
    expect(rebaseOnly.merges()).toEqual([]);
    expect(rebaseOnly.merge("rebase-only")).toMatchObject({ state: "blocked", reason: expect.stringContaining("rebase merges replace the committer identity") });
  });

  test("an empty rollup with CLEAN does not merge, and blocks after 3 min with no checks reported", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { checks: [] })] });
    await h.run(MERGE_SETTLE_MS - MERGE_POLL_MS);
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    await h.run(MERGE_POLL_MS * 3);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.noChecks });
  });

  test("required green checks merge after settling while Docker remains pending", async () => {
    const required = ["privacy-publication", "privacy-tracker-audit"];
    const h = harness({ required, lanes: [lane("L1")], prs: [openPr(11, {
      checks: [...required.map(green), pending("Docker")],
    })] });
    await h.run(MERGE_SETTLE_MS - MERGE_POLL_MS);
    expect(h.merges()).toEqual([]);
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merge("L1")?.state).toBe("merged");
    expect(h.merges()).toHaveLength(1);
    expect(h.prs.get(11)!.checks.at(-1)).toEqual(pending("Docker"));
  });

  test("a pending required context holds a CLEAN PR until it turns green", async () => {
    const required = ["privacy-publication", "privacy-tracker-audit"];
    const h = harness({ required, lanes: [lane("L1")], prs: [openPr(11, {
      checks: [green(required[0]!), pending(required[1]!), pending("Docker")],
    })] });
    await h.run(MERGE_SETTLE_MS * 4);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    h.prs.get(11)!.checks = [...required.map(green), pending("Docker")];
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
  });

  test("UNSTABLE with green required contexts merges while an optional job is pending", async () => {
    const required = ["privacy-publication", "privacy-tracker-audit"];
    const h = harness({ required, lanes: [lane("L1")], prs: [openPr(11, {
      checks: [...required.map(green), pending("Docker")], mergeStateStatus: "UNSTABLE",
    })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merge("L1")?.state).toBe("merged");
    expect(h.merges()).toHaveLength(1);
  });

  test("a retained update's head is admitted without another GitHub update", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.sweep();
    h.commits.set(HEAD_B, { parents: [HEAD_A, MAIN_1], committer: "web-flow" });
    retainedUpdate(h, HEAD_B, { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN", checks: [] });
    await h.sweep();
    Object.assign(h.prs.get(11)!, { checks: [green("ci")], mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
      expect(h.merges()).toEqual([["pr", "merge", "11", "--repo", REPO, "--squash", "--author-email", fixtureNoreply, "--match-head-commit", HEAD_B]]);
    expect(h.merge("L1")).toMatchObject({ state: "merged", chain: [HEAD_A, HEAD_B], mergedHead: HEAD_B });
    expect(h.merge("L1")!.updates).toEqual([{ requestedAt: iso(T0), head: HEAD_B, attempt: 0 }]);
    expect(h.updates()).toHaveLength(0);
  });

  test("a partial rollup on a retained update's new head cannot reuse old green checks", async () => {
    const h = harness({ required: ["ci", "lint"], lanes: [lane("L1")], prs: [openPr(11, { checks: [green("ci"), green("lint")] })] });
    await h.sweep();
    h.commits.set(HEAD_B, { parents: [HEAD_A, MAIN_1], committer: "web-flow" });
    retainedUpdate(h, HEAD_B, { checks: [green("ci")] });
    await h.run(MERGE_SETTLE_MS * 3);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for lint" });
    h.prs.get(11)!.checks = [green("ci"), green("lint")];
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(h.updates()).toHaveLength(0);
  });

  test("an optional check seen before a retained update need not report on its new head", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("L1")], prs: [openPr(11, { checks: [green("ci"), green("Docker")] })] });
    await h.sweep();
    h.commits.set(HEAD_B, { parents: [HEAD_A, MAIN_1], committer: "web-flow" });
    retainedUpdate(h, HEAD_B, { checks: [green("ci")] });
    expect(h.merge("L1")?.seenChecks).toContain("Docker");
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merge("L1")).toMatchObject({ state: "merged", chain: [HEAD_A, HEAD_B], mergedHead: HEAD_B });
    expect(h.updates()).toHaveLength(0);
  });

  test.each(["unreadable", "open", "malformed"] as const)("an accepted queue request with %s confirmation stays merging until landing is proved", async queuedMerge => {
    const h = harness({ queuedMerge, lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(h.prs.get(11)!.state).toBe("OPEN");
    expect(h.merge("L1")).toMatchObject({ state: "merging", mergedAt: null });
    h.prs.get(11)!.state = "MERGED";
    await h.run(MERGE_POLL_MS * 2, () => h.merge("L1")?.state === "merged");
    expect(h.merge("L1")?.state).toBe("merged");
    expect(h.merges()).toHaveLength(1);
  });

  test.each(["[]", "[]\n[]\n", "[{\"type\":\"pull_request\"}]\n[]"])("empty requirements allow a settled PR to merge: %s", async (rulesRead) => {
    const h = harness({ rulesRead, lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS * 2, () => h.merge("L1")?.state === "merged");
    expect(h.merge("L1")?.state).toBe("merged");
    expect(h.merges()).toHaveLength(1);
  });

  test.skipIf(!Bun.which("gh"))("required-check arguments are accepted by the installed GitHub CLI offline", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.sweep();
    const reads = h.calls.filter(args => args[0] === "api" && args[1]?.includes("/branches/"));
    expect(reads).toHaveLength(2);
    for (const args of reads) {
      // --help validates real flags without credentials or a network request.
      expect(execFileSync("gh", [...args, "--help"], { encoding: "utf8", timeout: 5_000 })).toContain("--jq");
    }
  });

  test.skipIf(!Bun.which("gh"))("GitHub CLI emits compact page records for empty and inherited branch rules", async () => {
    const pages: unknown[] = [
      [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ruleset-ci" }] } }],
      [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "inherited-ci" }] } }],
    ];
    const requests: string[] = [];
    let serveEmpty = true;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(request) {
        const url = new URL(request.url);
        requests.push(url.pathname + (url.searchParams.has("page") ? "?page=2" : ""));
        const index = url.searchParams.has("page") ? 1 : 0;
        return Response.json(url.pathname === "/empty" ? [] : pages[index], {
          headers: url.pathname !== "/empty" && index === 0
            ? { Link: `<${url.origin}/rules?page=2>; rel="next"` } : {},
        });
      },
    });
    try {
      const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
      const run = h.ports.run;
      h.ports.run = async (args) => {
        if (!args[1]?.includes("/rules/branches/")) return run(args);
        // A fixed inert token satisfies gh's auth preflight; only our listener is used.
        const child = Bun.spawn(["gh", "api", `${server.url}${serveEmpty ? "empty" : "rules"}`, ...args.slice(2)], {
          env: { ...process.env, GH_TOKEN: "offline", GH_ENTERPRISE_TOKEN: "offline", GITHUB_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
          stdout: "pipe", stderr: "pipe", timeout: 5_000,
        });
        const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
        return stdout;
      };
      await h.run(MERGE_SETTLE_MS * 2, () => h.merge("L1")?.state === "merged");
      expect(h.merge("L1")?.state).toBe("merged");
      expect(requests).toEqual(["/empty", "/empty"]);
      serveEmpty = false;
      resetAutoMergeForTests();
      const inherited = harness({ lanes: [lane("L2")], prs: [openPr(12)] });
      const original = inherited.ports.run;
      inherited.ports.run = args => args[1]?.includes("/rules/branches/") ? h.ports.run(args) : original(args);
      await inherited.sweep();
      expect(inherited.merge("L2")?.reason).toBe("waiting for ruleset-ci, inherited-ci");
      expect(requests).toEqual(["/empty", "/empty", "/rules", "/rules?page=2"]);
      inherited.prs.get(12)!.checks = [green("ci"), green("ruleset-ci"), green("inherited-ci")];
      await inherited.run(MERGE_SETTLE_MS * 2, () => inherited.merge("L2")?.state === "merged");
      expect(inherited.merge("L2")?.state).toBe("merged");
      resetAutoMergeForTests();
      pages[1] = {};
      const broken = harness({ lanes: [lane("L3")], prs: [openPr(13)] });
      const brokenRun = broken.ports.run;
      broken.ports.run = args => args[1]?.includes("/rules/branches/") ? h.ports.run(args) : brokenRun(args);
      await broken.run(MERGE_SETTLE_MS * 2);
      expect(broken.merge("L3")).toMatchObject({ state: "blocked", reason: expect.stringMatching(/^GitHub read /) });
      expect(broken.merges()).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test("active ruleset contexts across pages hold a CLEAN PR until every check arrives", async () => {
    const h = harness({ required: ["ci"], rulesRead: [
      [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }, { context: "ruleset-ci" }] } }],
      [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "inherited-ci" }] } }],
    ].map(page => JSON.stringify(page)).join("\n"), lanes: [lane("L1")], prs: [openPr(11, { base: "release/next" })] });
    await h.run(MERGE_SETTLE_MS * 2);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for ruleset-ci, inherited-ci" });
    expect(h.calls).toContainEqual(["api", `repos/${REPO}/rules/branches/release%2Fnext`, "--paginate", "--jq", "@json"]);
    expect(h.calls.some(args => args[1] === `repos/${REPO}/branches/release%2Fnext`)).toBe(true);
    h.prs.get(11)!.checks = [green("ci"), green("ruleset-ci"), pending("inherited-ci")];
    await h.run(MERGE_POLL_MS * 2);
    expect(h.merges()).toEqual([]);
    h.prs.get(11)!.checks = [green("ci"), green("ruleset-ci"), green("inherited-ci")];
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("L1")?.state).toBe("merged");
  });

  const planRefusal = "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)";

  test("a plan-gated rules read allows a merge after declared and classic checks settle on the reviewed head", async () => {
    const h = harness({ rulesRefusal: planRefusal, required: ["build"], declaredChecks: '{"requiredChecks":["ci"]}',
      queuedMerge: "open", lanes: [lane("L1")], prs: [openPr(11, { base: "release/next" })] });
    await h.sweep();
    expect(h.calls).toContainEqual(["api", `repos/${REPO}/rules/branches/release%2Fnext`, "--paginate", "--jq", "@json"]);
    expect(h.calls).toContainEqual(["api", `repos/${REPO}/contents/.delegatus/required-checks.json?ref=${MAIN_1}`,
      "--header", "Accept: application/vnd.github.raw+json"]);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for build", readFailures: 0 });

    h.prs.get(11)!.checks = [green("build")];
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for ci" });
    expect(h.writes).toEqual([]);

    h.prs.get(11)!.checks = [green("build"), green("ci")];
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merge("L1")).toMatchObject({ state: "merging", postMergeWatch: true });
    expect(h.merges()).toHaveLength(1);
    expect(h.merges()[0]!.slice(-2)).toEqual(["--match-head-commit", HEAD_A]);

    resetAutoMergeForTests();
    h.prs.get(11)!.state = "MERGED";
    await h.run(MERGE_POLL_MS * 2, () => h.merge("L1")?.state === "merged");
    expect(h.merge("L1")).toMatchObject({ state: "merged", mergedHead: HEAD_A, readFailures: 0, postMergeWatch: true });
    expect(h.writes).toHaveLength(1);
  });

  test("a declared check that registers late as red never permits dispatch", async () => {
    const h = harness({ rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci","audit"]}',
      lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for audit" });
    expect(h.writes).toEqual([]);
    h.prs.get(11)!.checks = [green("ci"), red("audit")];
    h.prs.get(11)!.mergeStateStatus = "UNSTABLE";
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: 'check "audit" failed', readFailures: 0 });
    expect(h.writes).toEqual([]);
  });

  test.each(["red", "missing", "incomplete"] as const)("fallback holds a same-head rollup that becomes %s during the final target read", async verdict => {
    const h = harness({ rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}',
      lanes: [lane("L1")], prs: [openPr(11)] });
    const run = h.ports.run;
    let targetReads = 0;
    h.ports.run = async args => {
      if (args[1] === `repos/${REPO}/pulls/11` || args[1] === "graphql") {
        expect(h.merge("L1")?.state).toBe("merging");
        targetReads++;
        await Promise.resolve();
        const pr = h.prs.get(11)!;
        if (verdict === "incomplete" && args[1] === "graphql") return dispatchView(pr, MAIN_1, true);
        pr.checks = verdict === "red" ? [red("ci")] : [];
      }
      return run(args);
    };
    await h.run(MERGE_SETTLE_MS);
    expect(targetReads).toBe(1);
    expect(h.writes).toEqual([]);
    const reasons = { red: 'check "ci" failed', missing: "waiting for ci", incomplete: "complete check rollup" };
    expect(h.merge("L1")?.reason).toContain(reasons[verdict]);
    expect(h.merge("L1")?.effectUncertain).toBeUndefined();
  });

  test.each(["classic", "ruleset"])("fallback keeps the %s publisher after a complete policy read", async source => {
    const options = { rulesRefusal: "", declaredChecks: '{"requiredChecks":["ci","audit"]}',
      rulesRead: source === "ruleset"
        ? '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"audit","integration_id":123}]}}]' : "[]",
      lanes: [lane("L1")], prs: [openPr(11)] };
    const h = harness(options);
    let classicPinned = source === "classic";
    const run = h.ports.run;
    h.ports.run = args => {
      if (classicPinned && args[1] === `repos/${REPO}/branches/main` && args.at(-1) !== ".commit.sha") return Promise.resolve('["audit"]');
      if (classicPinned && args[1] === `repos/${REPO}/branches/main/protection`) {
        return Promise.resolve('["audit",{"context":"audit","app_id":123}]');
      }
      return run(args);
    };
    await h.sweep();
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    resetAutoMergeForTests();
    classicPinned = false;
    options.rulesRefusal = planRefusal;
    h.prs.get(11)!.checks = [green("ci"), appCheck(green("audit"), 456)];
    await h.run(MERGE_SETTLE_MS);
    expect(h.writes).toEqual([]);
    expect(h.merge("L1")?.reason).toContain("GitHub App 123");

    h.prs.get(11)!.checks = [green("ci"), appCheck(green("audit"), 456), green("audit")];
    await h.run(MERGE_POLL_MS);
    expect(h.writes).toEqual([]);
    expect(h.merge("L1")?.reason).toContain("GitHub App 123");

    let reservations = 0;
    h.afterMutation(async record => {
      if (record.merge?.state !== "merging") return;
      reservations++;
      h.prs.get(11)!.checks = [green("ci"), appCheck(green("audit"), 456)];
    });
    h.prs.get(11)!.checks = [green("ci"), appCheck(green("audit"), 123)];
    await h.sweep();
    expect(reservations).toBe(1);
    expect(h.writes).toEqual([]);
    expect(h.merge("L1")?.reason).toBe("PR readiness changed before merge dispatch: waiting for audit (GitHub App 123)");

    h.afterMutation(null);
    h.prs.get(11)!.checks = [green("ci"), appCheck(red("audit"), 456), appCheck(green("audit"), 123)];
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("L1")?.state).toBe("merged");
  });

  test("a name-only stored policy needs a complete read to reestablish publisher evidence", async () => {
    const options = { rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}',
      lanes: [lane("L1")], prs: [openPr(11)] };
    const h = harness(options);
    const file = branchRequirementsFile(REPO, "main");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ revision: 1, contexts: ["ci"] }));
    await h.run(MERGE_SETTLE_MS);
    expect(h.writes).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: expect.stringContaining("recorded required check publishers") });
  });

  test.each([
    ["no token", false, "GitHub App read refused"],
    ["no token", true, "GitHub App read refused"],
    ["HTTP 401", false, "GitHub read authentication failed"],
    ["HTTP 401", true, "GitHub read authentication failed"],
  ] as const)("a declaration read with %s preserves its diagnostic (red check: %s)", async (refusal, hasRed, diagnostic) => {
    const { githubRunner } = await import("../monitor/githubEvidence");
    const h = harness({ rulesRefusal: planRefusal, lanes: [lane("L1")],
      prs: [openPr(11, { checks: [hasRed ? red("ci") : green("ci")] })] });
    const run = h.ports.run;
    const isDeclaration = (args: string[]) => args[1]?.includes("/contents/.delegatus/required-checks.json");
    const tokens = new ForgeAppTokenSource(async () => ({ token: "", expiresAt: null }));
    const asApp = forgeAppWriter(sandbox, 1_000, { tokens, exec: async () => { throw new Error("unexpected App call"); } });
    let cliReads = 0;
    h.ports.run = githubRunner(sandbox, 1_000, {
      declared: () => true,
      asApp: async (args, repo) => {
        if (!isDeclaration(args)) return run(args);
        if (refusal === "no token") return asApp(args, repo);
        throw Object.assign(new Error("Command failed: gh"), { stderr: "gh: Bad credentials (HTTP 401)" });
      },
      exec: async () => { cliReads++; throw new Error("unexpected CLI fallback"); },
    });
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("L1")).toMatchObject({
      state: "blocked", reason: `${diagnostic}: details withheld for privacy`, readFailures: 3,
    });
    expect(cliReads).toBe(0);
    expect(h.writes).toEqual([]);
  });

  test("a previously verified ruleset check cannot disappear when the rules cache expires", async () => {
    const options = { required: ["ci"], rulesRead: '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"audit"}]}}]',
      rulesRefusal: "", declaredChecks: '{"requiredChecks":["ci"]}', lanes: [lane("L1")], prs: [openPr(11)] };
    const h = harness(options);
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for audit", seenChecks: ["ci"] });
    options.rulesRefusal = planRefusal;
    h.advance(31 * 60_000);
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for audit" });
    h.advance(MERGE_WAIT_LIMIT_MS);
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: `GitHub branch protection unreadable on this plan: ${MERGE_REASONS.checksTimeout}: waiting for audit` });
    expect(h.writes).toEqual([]);
  });

  test.each(["missing", "red"])("a new process still requires a recorded audit check that is %s", async audit => {
    const h = harness({ required: ["ci"],
      rulesRead: '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"audit"}]}}]',
      lanes: [lane("L1")], prs: [openPr(11)] });
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for audit" });

    const child = Bun.spawn([process.execPath, "--eval", `
      import { sweepAutoMerge } from "./src/lib/forge/autoMerge.ts";
      const lane = ${JSON.stringify(h.pipeline("L1"))};
      const pr = ${JSON.stringify({
        state: "OPEN", headRefOid: HEAD_A, baseRefName: "main", mergeStateStatus: "UNSTABLE", mergeable: "MERGEABLE",
        statusCheckRollup: [green("ci"), ...(audit === "red" ? [red("audit")] : [])].map(check => ({ __typename: "CheckRun", ...check })),
      })};
      let writes = 0;
      await sweepAutoMerge({
        now: () => ${h.now() + MERGE_SETTLE_MS},
        setting: () => ({ enabled: true, changedAt: ${JSON.stringify(iso(T0 - 1000))} }),
        loadPipelines: () => [structuredClone(lane)],
        mutate: async (id, change) => id === lane.id && change(lane),
        pullRequestOf: () => ({ repository: ${JSON.stringify(REPO)}, number: 11 }),
        cachedState: () => null,
        run: async args => {
          if (args[0] === "pr") return JSON.stringify(pr);
          if (args[0] === "repo") return "{}";
          if (args[1].includes("/reviews")) return "";
          if (args[1].includes("/rules/branches/")) throw Object.assign(new Error("Command failed: gh"), { stderr: ${JSON.stringify(planRefusal)} });
          if (args[1].includes("/contents/")) return '{"requiredChecks":["ci"]}';
          if (args[1].includes("/pulls/")) return JSON.stringify({ base: pr.baseRefName, baseTip: ${JSON.stringify(MAIN_1)}, head: pr.headRefOid, state: "open" });
          if (args.at(-1) === ".commit.sha") return ${JSON.stringify(MAIN_1)};
          if (args[1].includes("/branches/")) return args.at(-1) === ${JSON.stringify(legacyClassicQuery)}
            ? '["ci"]' : '[{"context":"ci","app_id":null}]';
          throw new Error("Unexpected read");
        },
        write: async (_args, _repo, beforeDispatch) => {
          beforeDispatch?.();
          writes++;
          pr.state = "MERGED";
          return "";
        },
      });
      console.log(JSON.stringify({ merge: lane.merge, writes }));
    `], { stdout: "pipe", stderr: "pipe" });
    const [exit, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, error).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ writes: 0, merge: audit === "red"
      ? { state: "blocked", reason: 'check "audit" failed' }
      : { state: "waiting-checks", reason: "waiting for audit" } });
  });

  test("a later complete read can replace recorded requirements", async () => {
    const options = { rulesRead: '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"audit"}]}}]',
      rulesRefusal: "", declaredChecks: '{"requiredChecks":["ci"]}', lanes: [lane("L1")], prs: [openPr(11)] };
    const h = harness(options);
    await h.sweep();
    expect(h.merge("L1")?.reason).toBe("waiting for audit");
    resetAutoMergeForTests();
    options.rulesRead = "[]";
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    resetAutoMergeForTests();
    options.rulesRefusal = planRefusal;
    await h.run(MERGE_SETTLE_MS);
    expect(h.writes).toHaveLength(1);
    expect(h.merge("L1")?.state).toBe("merged");
  });

  test.each(["reservation", "app-token"])("a retarget at %s blocks a fallback merge on the same head", async seam => {
    const h = harness({ rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}',
      lanes: [lane("L1")], prs: [openPr(11)] });
    let writes = 0;
    const retarget = () => { h.prs.get(11)!.base = "release"; };
    if (seam === "reservation") {
      h.afterMutation(async record => { if (record.merge?.state === "merging") retarget(); });
    } else {
      h.ports.write = forgeWriter(h.ports.run, forgeAppWriter(sandbox, 1_000, {
        tokens: new ForgeAppTokenSource(async () => { retarget(); return { token: "fixture", expiresAt: null }; }),
        exec: async () => { writes++; return ""; },
      }), () => true);
    }
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: "PR target branch changed before merge dispatch" });
    expect(h.prs.get(11)?.head).toBe(HEAD_A);
    expect(h.writes).toEqual([]);
    expect(writes).toBe(0);
  });

  test("the fallback declaration must still bind the live base commit at dispatch", async () => {
    const h = harness({ rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}',
      lanes: [lane("L1")], prs: [openPr(11)] });
    const run = h.ports.run;
    h.ports.run = async args => {
      if (args[1] === "graphql") return dispatchView(h.prs.get(11)!, MAIN_2);
      if (args[1] === `repos/${REPO}/pulls/11`) return JSON.stringify({ base: "main", baseTip: MAIN_2, head: HEAD_A, state: "open" });
      return run(args);
    };
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("L1")).toMatchObject({ state: "queued", reason: "Target branch check policy changed before merge dispatch" });
    expect(h.writes).toEqual([]);
  });

  test("a newly required context between readiness and dispatch holds the merge", async () => {
    const options = { required: ["ci"], lanes: [lane("L1")], prs: [openPr(11)] };
    const h = harness(options);
    h.afterMutation(async record => { if (record.merge?.state === "merging") options.required = ["ci", "audit"]; });
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("L1")).toMatchObject({ state: "queued", reason: "Target branch check policy changed before merge dispatch" });
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for audit" });
    expect(h.writes).toEqual([]);
  });

  test.each(["gh: Bad credentials (HTTP 401)", "gh: Resource not accessible by integration (HTTP 403)"])(
    "a merge method read refused with %s uses authentication handling",
    async methodRefusal => {
      const h = harness({ rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}', methodRefusal,
        lanes: [lane("L1")], prs: [openPr(11)] });
      let reservations = 0;
      h.afterMutation(async record => { if (record.merge?.state === "merging") reservations++; });
      await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 3);
      expect(h.merge("L1")).toMatchObject({
        state: "blocked", reason: "GitHub read authentication failed: details withheld for privacy", readFailures: 3,
      });
      expect(reservations).toBe(0);
      expect(h.writes).toEqual([]);
    },
  );

  test.each([undefined, '{"requiredChecks":[]}', '{"requiredChecks":["ci",42]}', "malformed"])(
    "plan-restricted rules with an inconclusive base declaration %j block even when visible checks are green",
    async declaredChecks => {
      const h = harness({ rulesRefusal: planRefusal, declaredChecks, lanes: [lane("L1")], prs: [openPr(11)] });
      await h.run(MERGE_SETTLE_MS);
      expect(h.merge("L1")).toMatchObject({
        state: "blocked",
        reason: PLAN_UNKNOWN_STEP,
        readFailures: 0,
      });
      expect(h.writes).toEqual([]);
    },
  );

  test.each(["gh: Bad credentials (HTTP 401)", "gh: Resource not accessible by integration (HTTP 403)"])(
    "a branch rules read refused with %s blocks as authentication",
    async rulesRefusal => {
      const h = harness({ rulesRefusal, lanes: [lane("L1")], prs: [openPr(11)] });
      await h.run(MERGE_SETTLE_MS);
      expect(h.merge("L1")).toMatchObject({
        state: "blocked", reason: "GitHub read authentication failed: details withheld for privacy", readFailures: 3,
      });
      expect(h.calls.some(args => args[1]?.includes("/contents/"))).toBe(false);
      expect(h.writes).toEqual([]);
    },
  );

  test("three post-merge watches share a rules probe and resume after the plan backoff", async () => {
    const lanes = [lane("L1"), lane("L2"), lane("L3")];
    const landed = ["d", "e", "f"].map(letter => letter.repeat(40));
    const options = { rulesRefusal: planRefusal, rulesRead: "[]", declaredChecks: '{"requiredChecks":["ci"]}',
      lanes, prs: landed.map((mergeCommit, i) => openPr(11 + i, { mergeCommit })) };
    const h = harness(options);
    await h.run(4 * MERGE_SETTLE_MS, () => lanes.every(lane => h.merge(lane.id)?.state === "merged"));
    for (const lane of lanes) expect(h.merge(lane.id)).toMatchObject({ state: "merged", postMergeWatch: true });
    expect(h.writes).toHaveLength(3);

    resetAutoMergeForTests();
    const run = h.ports.run;
    const commitReads: string[] = [];
    const ports = { ...h.ports, prepareRead: async () => {}, run: async (args: string[]) => {
      const prefix = `repos/${REPO}/commits/`;
      if (!args[1]?.startsWith(prefix)) return run(args);
      const ref = args[1].slice(prefix.length);
      if (ref.includes("/check-runs?")) return JSON.stringify(green("ci"));
      if (ref.includes("/status?")) return "";
      commitReads.push(ref);
      return JSON.stringify({ sha: ref === "main" ? MAIN_1 : ref });
    } };
    const host = globalThis as typeof globalThis & {
      __llvPostMergeRunning?: Promise<unknown> | null; __llvAutoMergeRunning?: Promise<unknown> | null;
      __llvIssueDeliveryRunning?: Promise<unknown> | null;
    };
    const sweep = async () => {
      scheduleAutoMerge(ports);
      await Promise.all([host.__llvPostMergeRunning, host.__llvAutoMergeRunning, host.__llvIssueDeliveryRunning]);
    };
    const rulesReads = () => h.calls.filter(args => args[1]?.includes("/rules/branches/")).length;
    const classicReads = () => h.calls.filter(args => args[1] === `repos/${REPO}/branches/main`).length;
    const previousReads = rulesReads();
    const previousClassicReads = classicReads();
    await sweep();
    expect(rulesReads()).toBe(previousReads + 1);
    expect(classicReads()).toBe(previousClassicReads + 1);
    expect(commitReads).toEqual([]);
    for (const lane of lanes) {
      expect(h.merge(lane.id)?.recovery).toBeUndefined();
      expect(h.merge(lane.id)?.postMergeVerifiedAt).toBeUndefined();
      expect(h.merge(lane.id)?.nextReadAt).toBe(iso(h.now() + 5 * MERGE_POLL_MS));
    }

    options.rulesRefusal = "";
    options.rulesRead = '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci"}]}}]';
    for (let tick = 0; tick < 4; tick++) {
      h.advance(MERGE_POLL_MS);
      await sweep();
    }
    expect(rulesReads()).toBe(previousReads + 1);
    expect(classicReads()).toBe(previousClassicReads + 1);
    expect(commitReads).toEqual([]);
    h.advance(MERGE_POLL_MS);
    await sweep();
    expect(rulesReads()).toBe(previousReads + 2);
    expect(classicReads()).toBe(previousClassicReads + 2);
    expect(commitReads.sort()).toEqual([...landed, "main", "main", "main"].sort());
    for (const lane of lanes) expect(h.merge(lane.id)?.postMergeVerifiedAt).toBe(iso(h.now()));
    expect(h.writes).toHaveLength(3);
  });

  for (const invalid of [
    { classicRead: "not-json" }, { classicRead: "null" }, { classicRead: '["ci",42]' },
    { rulesRead: "not-json" }, { rulesRead: "" }, { rulesRead: "  \n" }, { rulesRead: "{}" }, { rulesRead: "[{}]" }, { rulesRead: "[null]" },
    { rulesRead: "[]\nnot-json" }, { rulesRead: "[]\nnull" },
    { rulesRefusal: true },
    { rulesRead: '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci"}]}}]\n{}' },
    { rulesRead: '[{"type":"required_status_checks","parameters":{}}]' },
    { rulesRead: '[{"type":"required_status_checks","parameters":{"required_status_checks":[{}]}}]' },
  ]) {
    test(`invalid required-check discovery fails closed: ${JSON.stringify(invalid)}`, async () => {
      const h = harness({ ...invalid, lanes: [lane("L1")], prs: [openPr(11)] });
      await h.run(MERGE_SETTLE_MS * 2);
      expect(h.merges()).toEqual([]);
      expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: expect.stringMatching(/^GitHub read /) });
    });
  }

  test("failed discovery is read again after recovery without caching partial requirements", async () => {
    const options = { rulesRead: '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ruleset-ci"}]}}]\n{}',
      lanes: [lane("L1")], prs: [openPr(11)] };
    const h = harness(options);
    await h.sweep();
    expect(h.merge("L1")?.readFailures).toBe(1);
    expect(h.merges()).toEqual([]);
    options.rulesRead = "[]";
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(h.calls.filter(args => args[1]?.includes("/rules/branches/"))).toHaveLength(3);
    expect(h.calls.some(args => args[1] === `repos/${REPO}/branches/main` && args[2] === "--jq")).toBe(true);
  });

  test("a rollup missing a required context waits until it arrives", async () => {
    const h = harness({ required: ["privacy-publication"], lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS * 4);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: "waiting for privacy-publication" });
    h.prs.get(11)!.checks = [green("ci"), green("privacy-publication")];
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
  });

  test.each([false, true])("an admitted update readies only its verified tip and recovers a retained stop (%j)", async stopped => {
    const record = lane("L1");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    const pr = openPr(11);
    const h = harness({ required: ["ci"], lanes: [record], prs: [pr] });
    await h.sweep();
    retainedUpdate(h, HEAD_B, { isDraft: true });
    Object.assign(h.merge("L1")!.updates[0]!, { commit: HEAD_B, base: MAIN_1 });
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "checking", chain: [HEAD_A, HEAD_B], reviewedHead: HEAD_A });
    if (stopped) Object.assign(h.merge("L1")!, { state: "blocked", reason: MERGE_REASONS.draft, blockedAt: iso(T0) });
    pr.head = HEAD_A;
    await h.sweep();
    expect(pr.isDraft).toBe(true);
    pr.head = HEAD_B;
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 4, () => h.merges().length > 0);
    expect(h.writes.filter(w => w.args[1] === "ready").map(w => w.args.includes("--undo"))).toEqual([false]);
    expect(h.merge("L1")).toMatchObject({ state: "merged", reviewedHead: HEAD_A, mergedHead: HEAD_B, blockedAt: null });
    expect(h.pipeline("L1").publishedCommit).toBe(HEAD_A);
  });

  test.each([true, false])("a completed delivery needs a settled pass before queueing its draft (%j)", async passedStage => {
    const record = lane("completion");
    record.baseBranch = "main";
    record.delivery = { ...completedDelivery(record), operation: {
      id: "publication", epoch: 1, sha: HEAD_A, state: "settled", passedStage,
      result: { ok: true, sha: HEAD_A, remote: "published" },
    } };
    const pr = openPr(11, { isDraft: true });
    const h = harness({ required: ["ci"], lanes: [record], prs: [pr] });
    const queued: boolean[] = [];
    h.afterMutation(async row => { if (row.merge?.state === "queued") queued.push(!!pr.isDraft); });
    await h.sweep();
    expect(pr.isDraft).toBe(!passedStage);
    if (passedStage) expect(queued).toEqual([false]);
  });

  test("delivery takeover at ready dispatch refuses the old owner's write", async () => {
    const record = lane("takeover");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    const pr = openPr(11, { isDraft: true });
    const h = harness({ required: ["ci"], lanes: [record], prs: [pr] });
    await sweepAutoMerge({ ...h.ports, write: async (...args) => {
      h.pipeline(record.id).delivery!.epoch++;
      return h.ports.write(...args);
    } });
    expect(pr.isDraft).toBe(true);
    expect(h.writes).toEqual([]);
  });

  test("a published lane PR stays draft until every required check on its exact head is green", async () => {
    const record = lane("draft-readiness");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    const pr = openPr(11, { isDraft: true, checks: [green("ci")] });
    const h = harness({ required: ["ci", "privacy"], lanes: [record], prs: [pr] });
    await h.sweep();
    expect(h.writes.filter(write => write.args[0] === "pr" && write.args[1] === "ready")).toEqual([]);
    expect(h.prs.get(11)?.isDraft).toBe(true);
    expect(h.merge(record.id)).toMatchObject({ state: "blocked", reason: "the PR is a draft: waiting for privacy" });
    h.prs.get(11)!.checks = [green("ci"), red("privacy")];
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.merge(record.id)?.reason).toBe('the PR is a draft: check "privacy" failed');
    expect(h.merges()).toEqual([]);
    h.prs.get(11)!.checks = [green("ci"), green("privacy")];
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.prs.get(11)?.isDraft).toBe(false);
    expect(h.merge(record.id)?.state).toBe("waiting-checks");
    expect(h.writes.some(write => write.args[0] === "pr" && write.args[1] === "ready"
      && !write.args.includes("--undo"))).toBe(true);
  });

  for (const other of [red, pending]) {
    test.each([true, false])(`draft requires every independent ci result (${other.name}, green first %j)`, async greenFirst => {
      const record = lane("draft");
      record.baseBranch = "main";
      record.delivery = completedDelivery(record);
      record.publishedCommit = HEAD_A;
      const checks = [green("ci"), other("ci")];
      const pr = openPr(11, { isDraft: true, checks: greenFirst ? checks : checks.reverse() });
      const h = harness({ required: ["ci"], lanes: [record], prs: [pr] });
      await h.run(MERGE_SETTLE_MS);
      expect(h.writes).toEqual([]);
      expect(pr.isDraft).toBe(true);
      expect(h.merge(record.id)?.reason).toBe(other === red
        ? 'the PR is a draft: check "ci" failed' : "the PR is a draft: waiting for ci");
      pr.checks = [green("ci"), green("ci")];
      await h.sweep();
      expect(pr.isDraft).toBe(false);
      expect(h.merge(record.id)?.state).toBe("waiting-checks");
    });
  }

  test("a draft with no configured requirements names the missing policy even with optional green checks", async () => {
    const h = harness({ required: [], lanes: [lane("draft")], prs: [openPr(11, { isDraft: true })] });
    await h.sweep();
    expect(h.merge("draft")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.draft}: ${MERGE_REASONS.requiredEmpty}` });
    expect(h.writes).toEqual([]);
  });

  test("draft readiness runs with auto-merge disabled", async () => {
    const record = lane("draft-no-auto-merge");
    record.baseBranch = "main";
    record.state = "running";
    record.delivery = { ...completedDelivery(record), active: true, publish: "enabled" };
    record.publishedCommit = HEAD_A;
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: [record],
      prs: [openPr(11, { isDraft: true, checks: [green("ci")] })] });
    await h.sweep();
    expect(h.prs.get(11)?.isDraft).toBe(false);
    expect(h.merge("draft-no-auto-merge")).toBeUndefined();
  });

  test("the published head of a stage that did not pass keeps the PR a draft", async () => {
    const record = lane("parked-failed");
    record.baseBranch = "main";
    record.state = "needs_decision";
    record.delivery = { ...completedDelivery(record), active: true, publish: "enabled" };
    record.lastPassedCommit = HEAD_A;
    record.publishedCommit = HEAD_X;
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: [record],
      prs: [openPr(11, { head: HEAD_X, isDraft: true, checks: [green("ci")] })] });
    await h.sweep();
    expect(h.prs.get(11)?.isDraft).toBe(true);
    expect(h.writes).toEqual([]);
    // The lane accepts the head with a later pass: the same evidence readies it.
    h.pipeline(record.id).lastPassedCommit = HEAD_X;
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.prs.get(11)?.isDraft).toBe(false);
  });

  test("a completed lane whose last output commit stayed local gets its PR readied", async () => {
    // The record a privacy rewrite of the PR text leaves: the final read-only
    // stage committed its report locally and has no completion time.
    const record = lane("local-output");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.stages[1]!.outputs = ["review.md"];
    record.lastPassedCommit = HEAD_B;
    record.publishedCommit = HEAD_A;
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: [record],
      prs: [openPr(11, { isDraft: true, checks: [green("ci")] })] });
    await h.sweep();
    expect(h.prs.get(11)?.isDraft).toBe(false);
  });

  test.each([
    ["nothing accepted it", null, true, false],
    ["a passed review judged it", HEAD_X, false, false],
    ["the remote refused a later one", null, true, true],
  ] as const)("a completed lane still on a failed attempt's published head: %s", async (_name, reviewed, draft, superseded) => {
    const record = lane("completed-failed-head");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    const published = { sha: HEAD_X, parentSha: HEAD_A, at: iso(T0), by: "operator" as const };
    record.runs[0]!.attempts[0]!.headContinuation = superseded ? { ...published, sha: "9".repeat(40), published } : published;
    if (reviewed) record.runs[1]!.attempts[0]!.reviewHeadSha = reviewed;
    // A later stage moved the accepted head, so the parent no longer matches.
    record.lastPassedCommit = HEAD_B;
    record.publishedCommit = HEAD_X;
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: [record],
      prs: [openPr(11, { head: HEAD_X, isDraft: true, checks: [green("ci")] })] });
    await h.sweep();
    expect(h.prs.get(11)?.isDraft).toBe(draft);
  });

  test("a head that stops being accepted before the ready write keeps the PR a draft", async () => {
    const [record] = draftLanes([11]);
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: [record!], prs: [openPr(11, { isDraft: true })] });
    const write = h.ports.write;
    await sweepAutoMerge({ ...h.ports, write: (args, repository, guard) => {
      h.pipeline("draft-11").lastPassedCommit = HEAD_B;
      return write(args, repository, guard);
    } });
    expect(h.prs.get(11)?.isDraft).toBe(true);
  });

  /** Completed lanes with their own PR, one per number, on one repository and base. */
  const draftLanes = (numbers: number[]) => numbers.map(number => {
    const record = lane(`draft-${number}`);
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.delivery.target.pr = number;
    record.publishedCommit = HEAD_A;
    return record;
  });
  const tipRead = (args: string[]) => args[1] === `repos/${REPO}/branches/main` && args.at(-1) === ".commit.sha";
  const declaredRead = (args: string[]) => args[1]?.startsWith(`repos/${REPO}/contents/`) ?? false;
  const readinessRead = (args: string[]) => args[1] === "graphql";

  test.each([false, true])("a hold survives manual readiness (%s) and leaves the queue free for a peer", async manual => {
    const lanes = draftLanes([11, 12]);
    lanes[0]!.mergeHeldBy = "creator";
    const pr = openPr(11, { isDraft: true });
    const h = harness({ required: ["ci"], lanes, prs: [pr, openPr(12)] });
    await h.sweep();
    expect(pr.isDraft).toBe(true);
    if (manual) pr.isDraft = false;
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("draft-11")).toBeUndefined();
    expect(h.merge("draft-12")?.state).toBe("merged");
    expect(h.writes.map(write => write.args.slice(1, 3))).toEqual([["merge", "12"]]);

    delete h.pipeline("draft-11").mergeHeldBy;
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merge("draft-11")?.state).toBe("merged");
    expect(h.writes.slice(1).map(write => write.args.slice(1, 3))).toEqual(
      manual ? [["merge", "11"]] : [["ready", "11"], ["merge", "11"]]);
  });

  test("a hold on the same number in another upstream leaves the current owner eligible", async () => {
    const [foreign, owner] = draftLanes([11, 11]) as [Pipeline, Pipeline];
    foreign.id = foreign.delivery!.ownerId = "foreign";
    foreign.delivery!.target.prRepository = "other/upstream";
    foreign.mergeHeldBy = "creator";
    const pr = openPr(11, { isDraft: true });
    const h = harness({ required: ["ci"], lanes: [foreign, owner], prs: [pr, pr] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.writes.map(write => [write.args[1], write.repository])).toEqual([["ready", REPO], ["merge", REPO]]);
  });

  test.each([true, false])("a predecessor hold appearing at dispatch fences only that PR (draft %s)", async isDraft => {
    const [old, owner, peer] = draftLanes([11, 11, 12]) as [Pipeline, Pipeline, Pipeline];
    old.id = old.delivery!.ownerId = "predecessor";
    owner.delivery!.epoch++;
    const pr = openPr(11, { isDraft });
    const h = harness({ required: ["ci"], lanes: [old, owner, peer], prs: [pr, pr, openPr(12)] });
    const write = h.ports.write;
    h.ports.write = (args, repository, guard) => {
      if (args[2] === "11") h.pipeline(old.id).mergeHeldBy = "operator";
      return write(args, repository, guard);
    };
    // The first lane can reserve the writer only after its settle interval.
    // Once fenced, the peer gets its own full interval at the queue head.
    await h.run(2 * MERGE_SETTLE_MS + 2 * MERGE_POLL_MS, () => h.merge(peer.id)?.state === "merged");
    expect(h.pipeline(old.id).mergeHeldBy).toBe("operator");
    if (!isDraft) expect(h.merge(owner.id)?.state).toBe("queued");
    expect(h.writes.map(write => write.args.slice(1, 3))).toEqual([["merge", "12"]]);
    expect(pr.isDraft).toBe(isDraft);
    h.ports.write = write;
    delete h.pipeline(old.id).mergeHeldBy;
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 3);
    expect(h.writes.slice(1).map(write => write.args.slice(1, 3))).toEqual(
      isDraft ? [["ready", "11"], ["merge", "11"]] : [["merge", "11"]]);
  });

  test("a hold taken during credential acquisition stops the ready write", async () => {
    const h = harness({ required: ["ci"], lanes: draftLanes([11]), prs: [openPr(11, { isDraft: true })] });
    await sweepAutoMerge({ ...h.ports, write: (args, repository, guard) => {
      h.pipeline("draft-11").mergeHeldBy = "project seat";
      return h.ports.write(args, repository, guard);
    } });
    expect(h.pipeline("draft-11").mergeHeldBy).toBe("project seat");
    expect(h.writes).toEqual([]);
    expect(h.merge("draft-11")).toBeUndefined();
  });

  test("draft readiness reads the required-check policy once per repository and base in a pass", async () => {
    const h = harness({ setting: { enabled: false }, rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}',
      lanes: draftLanes([11, 12, 13]), prs: [11, 12, 13].map(number => openPr(number, { isDraft: true }))});
    for (let pass = 1; pass <= 2; pass++) {
      await h.sweep();
      expect(h.calls.filter(tipRead)).toHaveLength(pass);
      expect(h.calls.filter(declaredRead)).toHaveLength(pass);
      h.advance(MERGE_POLL_MS);
    }
    expect([11, 12, 13].map(number => h.prs.get(number)!.isDraft)).toEqual([false, false, false]);
  });

  test("one failed policy read keeps only its own lane draft in that pass", async () => {
    const h = harness({ setting: { enabled: false }, rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}',
      lanes: draftLanes([11, 12, 13]), prs: [11, 12, 13].map(number => openPr(number, { isDraft: true }))});
    let tipFailures = 1;
    const run = async (args: string[]) => {
      if (tipRead(args) && tipFailures-- > 0) throw Object.assign(new Error("Command failed: gh"), { stderr: "dial tcp: ENETUNREACH" });
      return h.ports.run(args);
    };
    await sweepAutoMerge({ ...h.ports, run });
    expect(h.calls.filter(tipRead)).toHaveLength(1);
    expect([11, 12, 13].map(number => h.prs.get(number)!.isDraft)).toEqual([true, false, false]);
  });

  test("a base that moves during a pass is read again before a later lane is judged", async () => {
    const h = harness({ setting: { enabled: false }, rulesRefusal: planRefusal, declaredChecks: '{"requiredChecks":["ci"]}',
      lanes: draftLanes([11, 12, 13]), prs: [11, 12, 13].map(number => openPr(number, { isDraft: true }))});
    let tip = MAIN_1;
    const run = async (args: string[]) => {
      if (tipRead(args)) { h.calls.push(args); return tip; }
      if (readinessRead(args)) {
        const number = Number(args.find(arg => arg.startsWith("number="))?.slice(7));
        if (number === 12) tip = MAIN_2;
        h.calls.push(args);
        return dispatchView(h.prs.get(number)!, tip);
      }
      return h.ports.run(args);
    };
    await sweepAutoMerge({ ...h.ports, run });
    expect(h.calls.filter(tipRead)).toHaveLength(2);
    expect([11, 12, 13].map(number => h.prs.get(number)!.isDraft)).toEqual([false, false, false]);
  });

  test.each(["readiness", "policy"])("draft %s logs the real CLI reason once per change and backs off", async source => {
    const { runGithubCliRead } = await import("./githubCli");
    const bin = fs.mkdtempSync(path.join(sandbox, "draft-cli-"));
    fs.writeFileSync(path.join(bin, "gh"), '#!/usr/bin/env bun\nconsole.error(process.env.DIAGNOSTIC); process.exit(1);\n', { mode: 0o700 });
    const h = harness({ setting: { enabled: false }, required: ["ci"], rulesRefusal: source === "policy" && planRefusal,
      lanes: draftLanes([11]), prs: [openPr(11, { isDraft: true })] });
    let attempts = 0;
    const run = async (args: string[]) => {
      if (!(source === "policy" ? tipRead(args) : readinessRead(args))) return h.ports.run(args);
      const diagnostic = ++attempts < 3 ? "dial tcp: ENETUNREACH" : "gh: access denied (HTTP 403)";
      return runGithubCliRead(args, { timeout: 5000,
        env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, DIAGNOSTIC: diagnostic } });
    };
    const observed = [];
    for (const step of [0, 30_000, 30_000, 60_000, 60_000]) {
      h.advance(step);
      await sweepAutoMerge({ ...h.ports, run });
      observed.push(attempts);
    }
    expect(observed).toEqual([1, 1, 2, 2, 3]);
    const errors = h.logs.filter(line => line.includes("draft-11: draft readiness failed"));
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("ENETUNREACH");
    expect(errors[1]).toContain("HTTP 403");
    expect(errors.join(" ")).not.toContain("MergeReadiness");
    expect(h.prs.get(11)!.isDraft).toBeTrue();
    expect(h.writes).toEqual([]);
  });

  test("a draft timeout reports its limit without the echoed command", async () => {
    const h = harness({ setting: { enabled: false }, lanes: draftLanes([11]), prs: [openPr(11, { isDraft: true })] });
    await sweepAutoMerge({ ...h.ports, run: async args => {
      if (readinessRead(args)) throw Object.assign(new Error("Command failed: gh " + args.join(" ")),
        { killed: true, signal: "SIGTERM", timeoutMs: 1200 });
      return h.ports.run(args);
    } });
    expect(h.logs.find(line => line.includes("draft-11: draft readiness failed"))).toContain("timed out: limit 1200 ms");
  });

  test("a lane whose draft-readiness read failed is not read again inside its backoff", async () => {
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: draftLanes([11]),
      prs: [openPr(11, { isDraft: true })] });
    let failing = true, attempts = 0;
    const run = async (args: string[]) => {
      if (readinessRead(args)) {
        attempts++;
        if (failing) throw Object.assign(new Error("Command failed: gh"), { stderr: "dial tcp: ENETUNREACH" });
      }
      return h.ports.run(args);
    };
    const ports = { ...h.ports, run };
    const observed: number[] = [];
    // Backoff: 60 s after the first failure (T0), 120 s after the second (T0+60 s).
    for (const step of [0, 30_000, 30_000, 60_000]) {
      h.advance(step);
      await sweepAutoMerge(ports);
      observed.push(attempts);
    }
    expect(observed).toEqual([1, 1, 2, 2]);
    expect(h.logs.filter(line => line.includes("draft-11: draft readiness failed"))).toHaveLength(1);
    expect(h.prs.get(11)!.isDraft).toBe(true);
    failing = false;
    h.advance(60_000);
    await sweepAutoMerge(ports);
    // The read, then the confirmation read after marking the PR ready.
    expect(attempts).toBe(4);
    expect(h.prs.get(11)!.isDraft).toBe(false);
    // A successful read ends the backoff: the next pass reads again.
    await sweepAutoMerge(ports);
    expect(attempts).toBe(5);
  });

  test("a new published head is read at once, even inside the previous head's backoff", async () => {
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: draftLanes([11]),
      prs: [openPr(11, { isDraft: true })] });
    let failing = true, attempts = 0;
    const ports = { ...h.ports, run: async (args: string[]) => {
      if (readinessRead(args) && (attempts++, failing)) throw Object.assign(new Error("Command failed: gh"), { stderr: "dial tcp: ENETUNREACH" });
      return h.ports.run(args);
    } };
    await sweepAutoMerge(ports);
    expect(attempts).toBe(1);
    failing = false;
    h.pipeline("draft-11").lastPassedCommit = h.pipeline("draft-11").publishedCommit = HEAD_X;
    h.prs.get(11)!.head = HEAD_X;
    await sweepAutoMerge(ports);
    // The read, then the confirmation read after marking the PR ready.
    expect(attempts).toBe(3);
    expect(h.prs.get(11)!.isDraft).toBe(false);
  });

  test("a merged lane PR is not read for draft readiness", async () => {
    const h = harness({ setting: { enabled: false }, required: ["ci"], lanes: draftLanes([11, 12]),
      prs: [openPr(11, { isDraft: true }), openPr(12, { isDraft: true })] });
    h.pipeline("draft-12").merge = { state: "merged", repository: REPO, prNumber: 12 } as PipelineMerge;
    await sweepAutoMerge({ ...h.ports, cachedState: (_repository, number) => number === 11 ? "merged" : null });
    expect(h.calls.filter(readinessRead)).toEqual([]);
    expect(h.writes).toEqual([]);
  });

  test("a ready PR whose head no longer matches the published lane head stays ready", async () => {
    const record = lane("stale-ready-head");
    record.baseBranch = "main";
    record.delivery = { ...completedDelivery(record), active: true, publish: "enabled" };
    record.publishedCommit = HEAD_A;
    const h = harness({ required: ["ci"], lanes: [record], prs: [openPr(11, { isDraft: false, head: HEAD_X })] });
    await h.sweep();
    expect(h.prs.get(11)?.isDraft).toBe(false);
    expect(h.writes).toEqual([]);
  });

  /** The fields engine.ts retryMerge resets when the operator retries a stopped merge. */
  const retryStoppedMerge = (h: ReturnType<typeof harness>, id: string) => {
    const merge = h.pipeline(id).merge!;
    Object.assign(merge, { state: "queued", attempts: merge.attempts + 1, reason: null, blockedAt: null, readFailures: 0,
      nextReadAt: null, head: null, headSeenAt: null, lastChecks: null, updatedAt: iso(h.now()) });
    delete merge.optionalFailedChecks;
  };
  const undoWrites = (h: ReturnType<typeof harness>) => h.writes.filter(write => write.args[1] === "ready" && write.args.includes("--undo"));

  test("a PR a person marks ready under an unreadable plan policy is never turned back into a draft", async () => {
    const record = lane("plan-unknown");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    // A private repository on a plan without branch rules, no declaration and no CI.
    const options: Parameters<typeof harness>[0] = { rulesRefusal: planRefusal, lanes: [record],
      prs: [openPr(11, { isDraft: true, checks: [] })] };
    const h = harness(options);
    await h.sweep();
    expect(h.merge(record.id)).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.draft}: ${PLAN_UNKNOWN_STEP}` });
    expect(h.writes).toEqual([]);

    h.prs.get(11)!.isDraft = false;
    for (let pass = 0; pass < 3; pass++) {
      h.advance(MERGE_POLL_MS);
      await h.sweep();
    }
    expect(h.prs.get(11)!.isDraft).toBe(false);
    expect(undoWrites(h)).toEqual([]);
    expect(h.merge(record.id)).toMatchObject({ state: "blocked", reason: PLAN_UNKNOWN_STEP });

    retryStoppedMerge(h, record.id);
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.prs.get(11)!.isDraft).toBe(false);
    expect(undoWrites(h)).toEqual([]);
    expect(h.merge(record.id)).toMatchObject({ state: "blocked", reason: PLAN_UNKNOWN_STEP });

    // The named step: declare the checks, let them report, retry the merge.
    options.declaredChecks = '{"requiredChecks":["ci"]}';
    h.prs.get(11)!.checks = [green("ci")];
    retryStoppedMerge(h, record.id);
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(undoWrites(h)).toEqual([]);
  });

  test("a ready PR stays ready when its required-check policy cannot be read", async () => {
    const record = lane("policy-unreadable");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    const h = harness({ classicRead: "not-json", lanes: [record], prs: [openPr(11, { isDraft: false })] });
    for (let pass = 0; pass < 3; pass++) {
      await h.sweep();
      h.advance(MERGE_POLL_MS);
    }
    expect(h.prs.get(11)!.isDraft).toBe(false);
    expect(h.writes).toEqual([]);
    expect(h.merges()).toEqual([]);
  });

  test("retry-merge reads the base branch rules again instead of replaying a cached answer", async () => {
    const record = lane("retry-fresh");
    record.baseBranch = "main";
    record.delivery = completedDelivery(record);
    record.publishedCommit = HEAD_A;
    const options: Parameters<typeof harness>[0] = { required: ["ci", "e2e"], lanes: [record],
      prs: [openPr(11, { isDraft: true, checks: [green("ci")] })] };
    const h = harness(options);
    await h.sweep();
    expect(h.merge(record.id)).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.draft}: waiting for e2e` });
    const classicReads = () => h.calls.filter(args => args[1] === `repos/${REPO}/branches/main` && args.at(-1) !== ".commit.sha").length;
    const before = classicReads();

    // The operator drops e2e from protection and retries well inside the rules cache lifetime.
    options.required = ["ci"];
    h.advance(MERGE_POLL_MS);
    retryStoppedMerge(h, record.id);
    await h.sweep();
    expect(classicReads()).toBe(before + 1);
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 3, () => h.merges().length > 0);
    expect(h.prs.get(11)!.isDraft).toBe(false);
    expect(h.merges()).toHaveLength(1);
  });

  test("an empty rollup waits for required contexts until they report", async () => {
    const required = ["privacy-publication", "privacy-tracker-audit"];
    const h = harness({ required, lanes: [lane("L1")], prs: [openPr(11, { checks: [] })] });
    await h.run(MERGE_SETTLE_MS * 4);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "waiting-checks", reason: `waiting for ${required.join(", ")}` });
    h.prs.get(11)!.checks = required.map(green);
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
  });

  test("a set that grows between two reads restarts the wait", async () => {
    const h = harness({ required: ["ci", "late"], lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS - MERGE_POLL_MS);
    /* A workflow that registers late shows up, already green, on the read the
       merge would otherwise have happened on. */
    h.prs.get(11)!.checks = [green("ci"), green("late")];
    await h.sweep();
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.merges()).toHaveLength(1);
  });

  test("UNKNOWN and a null mergeable wait and never block, inside the 90-minute bound", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" })] });
    await h.run(30 * 60_000);
    expect(h.merge("L1")?.state).toBe("checking");
    Object.assign(h.prs.get(11)!, { mergeable: null });
    await h.run(30 * 60_000);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")?.state).toBe("checking");
    Object.assign(h.prs.get(11)!, { mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" });
    await h.run(MERGE_POLL_MS, () => h.merges().length > 0);
    expect(h.merge("L1")?.state).toBe("merged");
  });

  test("two retained update heads extend the legacy chain without a forge update", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.sweep();
    h.commits.set(HEAD_B, { parents: [HEAD_A, MAIN_1], committer: "web-flow" });
    h.commits.set(HEAD_C, { parents: [HEAD_B, MAIN_2], committer: "web-flow" });
    retainedUpdate(h, HEAD_B);
    await h.sweep();
    retainedUpdate(h, HEAD_C);
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toEqual([["pr", "merge", "11", "--repo", REPO, "--squash", "--author-email", fixtureNoreply, "--match-head-commit", HEAD_C]]);
    expect(h.merge("L1")).toMatchObject({ state: "merged", chain: [HEAD_A, HEAD_B, HEAD_C] });
    expect(h.updates()).toHaveLength(0);
  });

  test("a one-parent web-flow head cannot satisfy a retained update", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.sweep();
    h.commits.set(HEAD_X, { parents: [HEAD_A], committer: "web-flow" });
    retainedUpdate(h, HEAD_X);
    await h.run(MERGE_POLL_MS * 3);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged, chain: [HEAD_A] });
    expect(h.updates()).toHaveLength(0);
  });

  test("a push after the lane finished, with no update outstanding, blocks", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { head: HEAD_X })] });
    h.commits.set(HEAD_X, { parents: [HEAD_A, MAIN_1], committer: "web-flow" });
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
  });

  test.each(["owner", "unrelated"] as const)("a two-parent refresh by the %s committer %s review eligibility", async committer => {
    const completed = lane("L1");
    completed.delivery = completedDelivery(completed);
    const h = harness({ lanes: [completed], prs: [openPr(11)] });
    let refreshes = 0;
    Object.assign(h.ports, { startRefresh: async () => { refreshes += 1; return {}; } });
    await h.sweep();
    h.prs.get(11)!.head = HEAD_B;
    h.commits.set(HEAD_B, { parents: [HEAD_A, MAIN_1], identity: {
      name: "Fixture", email: committer === "owner" ? fixtureNoreply : "someone@example.invalid",
    } });
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(refreshes).toBe(committer === "owner" ? 1 : 0);
    if (committer === "unrelated") expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.headChanged });
  });

  test("pending required checks time out at 90 min, and not before", async () => {
    const h = harness({ required: ["e2e"], lanes: [lane("L1")], prs: [openPr(11, { checks: [green("ci"), pending("e2e")], mergeStateStatus: "UNSTABLE" })] });
    await h.run(MERGE_WAIT_LIMIT_MS - MERGE_POLL_MS);
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    await h.run(MERGE_POLL_MS * 2);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for e2e` });
  });

  test("the timeout retains ordinary and publisher-bound prerequisites together", async () => {
    const h = harness({ required: ["e2e"], rulesRead: '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"audit","integration_id":123}]}}]',
      lanes: [lane("mixed")], prs: [openPr(11, { checks: [pending("e2e"), appCheck(green("audit"), 456)] })] });
    await h.sweep();
    h.advance(MERGE_WAIT_LIMIT_MS);
    await h.sweep();
    expect(h.merge("mixed")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for audit (GitHub App 123), e2e` });
  });

  test("late optional failures do not delay a settled required set", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS - MERGE_POLL_MS);
    h.prs.get(11)!.checks = [green("ci"), red("late-optional")];
    await h.sweep();
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("L1")?.optionalFailedChecks).toEqual(["late-optional"]);
  });

  test("optional red checks merge with their names retained on the record", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("L1")], prs: [openPr(11, {
      checks: [red("slow"), green("ci"), red("audit")], mergeStateStatus: "UNSTABLE",
    })] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("L1")).toMatchObject({ state: "merged", reason: null, optionalFailedChecks: ["audit", "slow"] });
  });

  test.each([
    { required: ["ci"], verdict: "green", kind: "merge", reason: undefined, optional: ["audit"] },
    { required: [], verdict: "green", kind: "merge", reason: undefined, optional: ["audit"] },
    { required: ["ci"], verdict: "red", kind: "block", reason: 'check "ci" failed', optional: ["audit"] },
    { required: ["ci"], verdict: "pending", kind: "wait", reason: "waiting for ci", optional: ["audit"] },
    { required: null, verdict: "green", kind: "block", reason: 'check "audit" failed; the required check set is unknown', optional: [] },
  ] as const)("decideMerge required=$required verdict=$verdict", async row => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.sweep();
    const merge = structuredClone(h.merge("L1")!);
    const view = parsePullRequestView(JSON.stringify({ state: "OPEN", headRefOid: HEAD_A,
      mergeStateStatus: "UNSTABLE", mergeable: "MERGEABLE", statusCheckRollup: [] }))!;
    view.checks = [{ name: "audit", verdict: "red" }, { name: "ci", verdict: row.verdict }];
    merge.lastChecks = ["audit", "ci"];
    const decision = decideMerge(merge, view, row.required, T0 + MERGE_SETTLE_MS);
    expect(decision.kind).toBe(row.kind);
    if ("reason" in decision) expect(decision.reason).toBe(row.reason ?? null);
    if (decision.kind === "wait") expect(decision.state).toBe("waiting-checks");
    expect(merge.optionalFailedChecks).toEqual([...row.optional]);
    view.checks = [{ name: "ci", verdict: "green" }];
    decideMerge(merge, view, ["ci"], T0 + MERGE_SETTLE_MS);
    expect(merge.optionalFailedChecks).toEqual([]);
  });

  test.each([{ rulesRefusal: true }, { classicRead: "not-json" }, { rulesRead: "{}" }])(
    "unknown requirements keep every red check blocking: %j", async refusal => {
      const h = harness({ ...refusal, required: ["ci"], lanes: [lane("L1")],
        prs: [openPr(11, { checks: [green("ci"), red("audit")], mergeStateStatus: "UNSTABLE" })] });
      await h.sweep();
      expect(h.merges()).toEqual([]);
      expect(h.merge("L1")).toMatchObject({ state: "blocked", optionalFailedChecks: [],
        reason: 'check "audit" failed; the required check set is unknown' });
    });

  test("DIRTY blocks: a conflict is never resolved by the runner", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING", checks: [] })] });
    await h.sweep();
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.conflict });
    expect(h.updates()).toEqual([]);
  });

  test("two lanes in one repository merge one at a time, in completion order", async () => {
    const h = harness({
      lanes: [lane("L2", { closedAt: T0 - 500, head: HEAD_B }), lane("L1", { closedAt: T0 - 5_000 })],
      prs: [openPr(22, { head: HEAD_B }), openPr(11)],
    });
    await h.run(MERGE_SETTLE_MS - MERGE_POLL_MS);
    /* Only the head of the queue is read. */
    expect(h.calls.some((args) => args[1] === "view" && args[2] === "22")).toBe(false);
    expect(h.merge("L2")?.state).toBe("queued");
    await h.run(MERGE_SETTLE_MS * 3, () => h.merges().length === 2);
    expect(h.merges().map((args) => args[2])).toEqual(["11", "22"]);
    expect(h.merge("L1")?.state).toBe("merged");
    expect(h.merge("L2")?.state).toBe("merged");
  });

  test("off, nothing calls gh at all, and no lane is queued", async () => {
    const h = harness({ setting: { enabled: false }, lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS * 3);
    expect(h.calls).toEqual([]);
    expect(h.merge("L1")).toBeUndefined();
  });

  test("turning the setting off cancels a merge that only waits, and nothing calls gh pr merge", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_POLL_MS);
    expect(h.merge("L1")?.state).toBe("waiting-checks");
    h.setSetting({ enabled: false });
    await h.run(MERGE_SETTLE_MS * 3);
    expect(h.merges()).toEqual([]);
    expect(h.merge("L1")).toMatchObject({ state: "cancelled", reason: MERGE_REASONS.settingOff });
  });

  test("a lane that completed before the setting went on is not queued", async () => {
    const h = harness({ setting: { changedAt: iso(T0) }, lanes: [lane("L1", { closedAt: T0 - 60_000 })], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS * 2);
    expect(h.calls).toEqual([]);
    expect(h.merge("L1")).toBeUndefined();
  });

  test.each(["merge", "squash"] as const)("an invalid author retries a direct %s with only the machine trailer", async mergeMethod => {
    const h = harness({ mergeMethod, required: ["ci"], lanes: [lane("first")], prs: [openPr(11)] });
    h.refuseMerges(args => args.includes("--author-email") ? "GraphQL: Invalid email address. (mergePullRequest)" : null);
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    const command = ["pr", "merge", "11", "--repo", REPO, `--${mergeMethod}`];
    expect(h.merges()).toEqual([
      [...command, "--author-email", fixtureNoreply, "--match-head-commit", HEAD_A],
      [...command, "--body", DELEGATUS_COAUTHOR, "--match-head-commit", HEAD_A],
    ]);
    expect(h.merge("first")).toMatchObject({ state: "merged", mergedHead: HEAD_A, by: "auto-merge" });
    expect(h.logs.join(" ")).not.toContain(fixtureNoreply);
  });

  test("an author retry respects disabled machine attribution and never copies a rejected address", async () => {
    const { updateOperatorSettings } = await import("@/lib/operator/settings");
    const h = harness({ lanes: [lane("first")], prs: [openPr(11)] });
    expect(updateOperatorSettings({ commitAttribution: false }, iso(T0))?.commitAttribution?.value).toBe(false);
    try {
      h.refuseMerges(args => args.includes("--author-email") ? `GraphQL: Invalid email address: ${fixtureNoreply} (mergePullRequest)` : null);
      await h.run(MERGE_SETTLE_MS);
      expect(h.merges()[1]).toEqual(["pr", "merge", "11", "--repo", REPO, "--squash", "--match-head-commit", HEAD_A]);
      expect(h.merge("first")?.state).toBe("merged");
    } finally { updateOperatorSettings({ commitAttribution: true }, iso(T0)); }
  });

  test("an unrelated email error cannot trigger a retry or disclose the address", async () => {
    const h = harness({ lanes: [lane("first")], prs: [openPr(11)] });
    h.refuseMerges(`Invalid email address: ${fixtureNoreply} (updatePullRequest)`);
    await h.run(MERGE_SETTLE_MS);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("first")).toMatchObject({ state: "blocked", reason: "GitHub refused the merge: details withheld for privacy" });
    expect(h.logs.join(" ")).not.toContain(fixtureNoreply);
  });

  test("a second email refusal stops that PR and releases the serial queue", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("first"), lane("second", { closedAt: T0 })],
      prs: [openPr(11), openPr(22)] });
    h.refuseMerges(args => args[2] === "11" ? "Invalid email address" : null);
    await h.run(MERGE_SETTLE_MS * 3);
    expect(h.merges().map(args => args[2])).toEqual(["11", "11", "22"]);
    expect(h.merge("first")).toMatchObject({ state: "blocked", nextReadAt: null, reason: "GitHub refused the merge: Invalid email address" });
    expect(h.merge("second")?.state).toBe("merged");
    const child = Bun.spawn([process.execPath, "-e", `
      const { sweepAutoMerge } = await import("./src/lib/forge/autoMerge");
      const lanes = JSON.parse(process.env.MERGE_FIXTURE);
      await sweepAutoMerge({
        loadPipelines: () => lanes, now: () => ${h.now() + MERGE_WAIT_LIMIT_MS},
        setting: () => ({ enabled: true }), pullRequestOf: () => ({ repository: "${REPO}", number: 11 }),
        cachedState: () => null, run: async () => { console.log("read"); },
        write: async () => { console.log("write"); }, mutate: async () => { console.log("mutation"); },
      });
    `], { env: { ...process.env, MERGE_FIXTURE: JSON.stringify([h.pipeline("first")]) }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, out, err }).toEqual({ exit: 0, out: "", err: "" });
  });

  test("a restart during author revalidation resumes one flagless retry and frees the queue", async () => {
    const saved = process.env.MERGE_RETRY_FIXTURE;
    if (saved) {
      const { lanes, now } = JSON.parse(saved) as { lanes: Pipeline[]; now: number };
      const { isPipelineMerge } = await import("../pipelines/storedRecord");
      expect(lanes.every(row => isPipelineMerge(row.merge))).toBe(true);
      expect(isPipelineMerge({ ...lanes[0]!.merge, authorRetry: { head: HEAD_A } })).toBe(false);
      const h = harness({ required: ["ci"], lanes, prs: [openPr(11), openPr(22)] });
      h.advance(now - T0 + MERGE_POLL_MS);
      h.refuseMerges(args => args[2] === "11" ? "Invalid email address" : null);
      await h.run(3 * MERGE_SETTLE_MS);
      expect(h.merges().map(args => args[2])).toEqual(["11", "22"]);
      expect(h.merges()[0]).toEqual(["pr", "merge", "11", "--repo", REPO, "--squash", "--body", DELEGATUS_COAUTHOR, "--match-head-commit", HEAD_A]);
      expect(h.calls.slice(0, h.calls.indexOf(h.merges()[0]!)).some(args => args[1]?.includes("/11/reviews"))).toBe(true);
      expect(h.merge("first")).toMatchObject({ state: "blocked", nextReadAt: null });
      expect(h.merge("second")?.state).toBe("merged");
      console.log("retry reconciled");
      return;
    }
    const h = harness({ required: ["ci"], lanes: [lane("first"), lane("second", { closedAt: T0 })],
      prs: [openPr(11), openPr(22)] });
    h.refuseMerges("Invalid email address");
    const run = h.ports.run;
    let snapshot = "";
    h.ports.run = async args => {
      if (h.merges().length && args[1]?.includes("/11/reviews")) {
        snapshot = JSON.stringify({ lanes: h.ports.loadPipelines(), now: h.now() });
        throw new Error("review read interrupted");
      }
      return run(args);
    };
    await h.run(MERGE_SETTLE_MS);
    expect(h.merges()).toHaveLength(1);
    expect(h.merges()[0]).toContain("--author-email");
    expect(snapshot).not.toContain(fixtureNoreply);
    expect(JSON.parse(snapshot).lanes[0].merge).toMatchObject({ state: "queued",
      authorRetry: { repository: REPO, prNumber: 11, head: HEAD_A, attempt: 0 } });
    const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", "a restart during author revalidation"], {
      env: { ...process.env, MERGE_RETRY_FIXTURE: snapshot }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, out + err).toBe(0);
    expect(out + err).toContain("retry reconciled");
  });

  test.each([{ repository: "acme/other" }, { prNumber: 22 }, { head: HEAD_B }, { attempt: 1 }])(
    "a stored refusal with a different scope does not suppress attribution (%j)", async different => {
      const h = harness({ lanes: [lane("first")], prs: [openPr(11)] });
      await h.sweep();
      h.merge("first")!.authorRetry = { repository: REPO, prNumber: 11, head: HEAD_A, attempt: 0, ...different };
      h.advance(MERGE_SETTLE_MS);
      await h.sweep();
      expect(h.merges()[0]).toContain("--author-email");
      expect(h.merge("first")?.authorRetry).toBeUndefined();
    });

  test("a peer taking the slot before the retry starts leaves it available", async () => {
    const h = harness({ lanes: [lane("first"), lane("peer", { closedAt: T0 })], prs: [openPr(11), openPr(22)] });
    h.refuseMerges(args => args.includes("--author-email") ? "Invalid email address" : null);
    h.afterMutation(async record => {
      if (record.id === "first" && record.merge?.state === "merging" && h.merges().length === 1) {
        h.merge("peer")!.state = "merging";
      }
    });
    await h.run(MERGE_SETTLE_MS);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("first")).toMatchObject({ state: "queued", authorRetry: { head: HEAD_A } });
    h.afterMutation(null);
    h.prs.get(22)!.state = "MERGED";
    await h.run(MERGE_SETTLE_MS);
    expect(h.merges().map(args => args.includes("--author-email"))).toEqual([true, false]);
    expect(h.merge("first")?.state).toBe("merged");
  });

  test("an unconfirmed flagless write is reconciled only by its receipt", async () => {
    const h = harness({ queuedMerge: "unreadable", lanes: [lane("first")], prs: [openPr(11)] });
    h.refuseMerges(args => args.includes("--author-email") ? "Invalid email address" : null);
    await h.run(MERGE_SETTLE_MS);
    expect(h.merge("first")?.state).toBe("merging");
    expect(h.merge("first")?.authorRetry).toBeUndefined();
    const restarted = harness({ lanes: h.ports.loadPipelines(), prs: [openPr(11)] });
    restarted.advance(MERGE_WAIT_LIMIT_MS);
    await restarted.sweep();
    expect(restarted.merge("first")?.state).toBe("merging");
    restarted.prs.get(11)!.state = "MERGED";
    await restarted.run(MERGE_POLL_MS);
    expect(restarted.merge("first")?.state).toBe("merged");
    expect(restarted.writes).toEqual([]);
  });

  test.each(["head", "check", "review", "setting", "unreadable"] as const)("author retry rechecks %s after refusal", async changed => {
    const pr = openPr(11);
    const h = harness({ required: ["ci"], lanes: [lane("first")], prs: [pr] });
    h.refuseMerges(() => {
      if (changed === "head") pr.head = HEAD_B;
      if (changed === "check") pr.checks = [pending("ci")];
      if (changed === "review") pr.reviews = [review("CHANGES_REQUESTED")];
      if (changed === "setting") h.setSetting({ enabled: false });
      if (changed === "unreadable") pr.reviewRead = "refused";
      return "GraphQL: Invalid email address (mergePullRequest)";
    });
    await h.run(MERGE_SETTLE_MS);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("first")?.reason).toContain({
      head: MERGE_REASONS.headChanged, check: "waiting for ci", review: MERGE_REASONS.changesRequested,
      setting: "authority changed", unreadable: "GitHub read failed",
    }[changed]);
    expect(h.merge("first")?.state).not.toBe("merging");
    if (changed === "check") {
      const { pendingCheckNames } = await import("./mergeReasons");
      expect(h.merge("first")?.state).toBe("queued");
      expect(pendingCheckNames(h.merge("first"))).toBe("ci");
      pr.checks = [green("ci")];
      await h.run(MERGE_SETTLE_MS);
      expect(h.merges().map(args => args.includes("--author-email"))).toEqual([true, false]);
      expect(h.merge("first")?.state).toBe("blocked");
    }
  });

  test("an App merge without an author override never retries an email error", async () => {
    const file = path.join(sandbox, "forge-app-repositories.json");
    fs.writeFileSync(file, JSON.stringify([REPO]));
    try {
      const h = harness({ lanes: [lane("first")], prs: [openPr(11)] });
      h.refuseMerges("Invalid email address");
      await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
      expect(h.merges()).toHaveLength(1);
      expect(h.merges()[0]).not.toContain("--author-email");
      expect(h.merge("first")?.state).toBe("blocked");
    } finally { fs.unlinkSync(file); }
  });

  test("a merge GitHub refuses blocks with GitHub's words", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    h.refuseMerges("GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)");
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge("L1")).toMatchObject({
      state: "blocked",
      reason: "GitHub refused the merge: GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)",
    });
  });

  test("three unclassified read failures block with their diagnostic", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    h.prs.delete(11);
    await h.run(MERGE_POLL_MS * 2);
    expect(h.merge("L1")?.state).toBe("blocked");
    expect(h.merge("L1")?.reason).toMatch(/^GitHub read failed:/);
    expect(h.merges()).toEqual([]);
  });
});

test("large completed prefixes yield before scanning the full auto-merge sweep", async () => {
  const { performanceSpans, performanceSites } = await import("@/lib/performanceSpans");
  const template = harness({ lanes: [lane("bounded-template")], prs: [openPr(11)] });
  await template.sweep();
  const merge = template.merge("bounded-template")!;
  let stateReads = 0;
  let queueRowsVisited = 0;
  let resolveQueueTurn!: (visits: number) => void;
  const queueTurn = new Promise<number>(resolve => { resolveQueueTurn = resolve; });
  let queueTurnScheduled = false;
  performanceSpans.observeSite(site => {
    if (performanceSites[site] !== "forge.auto-merge.queue") return;
    queueRowsVisited++;
    if (!queueTurnScheduled) {
      queueTurnScheduled = true;
      setImmediate(() => resolveQueueTurn(queueRowsVisited));
    }
  });
  const rows = Array.from({ length: 804 }, (_, index) => {
    const row = {
      ...lane(`bounded-${index}`),
      merge: { ...structuredClone(merge), state: "queued", prNumber: index + 11, requestedAt: iso(T0 + index), nextReadAt: iso(T0 + 60_000) },
    } as unknown as Pipeline;
    Object.defineProperty(row, "state", { enumerable: true, get: () => { stateReads++; return "completed"; } });
    return row;
  });
  const ports = {
    now: () => T0, run: async () => "", write: async () => "", loadPipelines: () => rows,
    mutate: async () => false, setting: () => ({ enabled: true, changedAt: iso(T0 - 60_000), changedBy: "operator" }),
    pullRequestOf: () => null, cachedState: () => null, finishTask: () => "missing" as const,
  } as unknown as Parameters<typeof sweepAutoMerge>[0];
  try {
    const sweep = sweepAutoMerge(ports);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stateReads).toBeLessThan(40);
    await sweep;
    expect(await queueTurn).toBeLessThan(40);
  } finally { performanceSpans.observeSite(); }
});

describe("eligibility (#2187 §4.2)", () => {
  test.each([
    { label: "a read-only reviewer", roleId: "reviewer", access: "read-only" },
    { label: "a writable reviewer", roleId: "reviewer", access: "read-write" },
    { label: "a read-only run without a role", roleId: null, access: "read-only" },
  ] as const)("$label enters the queue without a fail edge", async ({ roleId, access }) => {
    const completed = lane("terminal-check");
    const effectiveRole = { ...completed.stages[1]!.effectiveRole, roleId, access };
    completed.stages[0]!.next = "check";
    Object.assign(completed.stages[1]!, { id: "check", effectiveRole });
    delete completed.stages[1]!.onFail;
    completed.runs[1]!.stageId = "check";
    Object.assign(completed.runs[1]!.attempts[0]!, { effectiveRole, reviewHeadSha: HEAD_A });
    const h = harness({ required: ["ci"], lanes: [completed], prs: [openPr(11)] });
    await h.sweep();
    expect(h.merge(completed.id)).toMatchObject({ state: "waiting-checks", head: HEAD_A });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS, () => h.merges().length > 0);
    expect(h.merge(completed.id)?.state).toBe("merged");
    expect(h.merges()).toHaveLength(1);
  });

  test("a failed terminal review without a fail edge blocks admission after an earlier pass", async () => {
    const completed = lane("terminal-failure");
    const review = completed.stages[1]!;
    review.next = "final-review";
    completed.stages.push({ ...review, id: "final-review", next: null, onFail: null });
    const passed = completed.runs[1]!.attempts[0]!;
    passed.reviewHeadSha = HEAD_A;
    completed.runs.push({ stageId: "final-review", attempts: [{ ...passed, state: "failed" }] });
    const h = harness({ lanes: [completed], prs: [openPr(11)] });
    await h.sweep();
    expect(h.merge(completed.id)).toBeUndefined();
    expect(h.writes).toEqual([]);
  });

  test("a writable non-reviewer run named review supplies no review evidence", async () => {
    const completed = lane("writable-review-name");
    const effectiveRole = completed.stages[0]!.effectiveRole;
    Object.assign(completed.stages[1]!, { effectiveRole, onFail: null });
    Object.assign(completed.runs[1]!.attempts[0]!, { effectiveRole, reviewHeadSha: HEAD_B });
    const h = harness({ lanes: [completed], prs: [openPr(11)] });
    await h.sweep();
    expect(h.merge(completed.id)).toMatchObject({ state: "waiting-checks", head: HEAD_A });
    expect(h.writes).toEqual([]);
  });

  test("a declared review gate still requires a current attempt that meets the merge bar", () => {
    expect(mergeEligible(lane("ok"))).toBe(true);
    const designReview = lane("design-review");
    designReview.stages[1]!.id = "design-review";
    designReview.stages[1]!.effectiveRole = BUILDER as Pipeline["stages"][number]["effectiveRole"];
    designReview.runs[1]!.stageId = "design-review";
    designReview.runs[1]!.attempts[0]!.effectiveRole = BUILDER as Pipeline["runs"][number]["attempts"][number]["effectiveRole"];
    expect(mergeEligible(designReview)).toBe(true);
    const missing = lane("missing", { reviews: [] });
    expect(mergeEligible(missing, true)).toBe(false);
    const historical = lane("historical");
    historical.runs[1]!.attempts[0]!.historical = true;
    expect(mergeEligible(historical, true)).toBe(false);
    const reassigned = lane("reassigned");
    reassigned.stages[1]!.onFail = null;
    reassigned.runs[1]!.attempts[0]!.effectiveRole = reassigned.stages[0]!.effectiveRole;
    expect(mergeEligible(reassigned, true)).toBe(false);
    expect(mergeEligible(lane("failed", { reviews: [{ n: 1, state: "failed" }] }), true)).toBe(false);
  });

  test("reviewless admission is limited to ordinary completed lanes with a PR", () => {
    const completed = lane("design");
    completed.stages = [{ ...completed.stages[0]!, next: null }];
    completed.runs = [completed.runs[0]!];
    expect(mergeEligible(completed, true)).toBe(true);
    expect(mergeEligible(completed, false)).toBe(false);
    expect(mergeEligible({ ...completed, state: "running" }, true)).toBe(false);
    expect(mergeEligible({ ...completed, refreshOf: { pipelineId: "parent", base: MAIN_1 } }, true)).toBe(false);
    expect(mergeEligible({ ...completed, proactiveTaskIds: ["proposal"] }, true)).toBe(false);
  });

  test("a spent nonterminal budget whose last fix passed is eligible, and so is a skipped or accepted review", () => {
    const spent = lane("spent", {
      reviews: [{ n: 1, state: "failed" }, { n: 2, state: "failed", budgetSpent: true }],
      builds: [{ n: 1, state: "passed" }, { n: 2, state: "passed", activatedBy: { stageId: "review", attempt: 1, edge: "fail" } }, { n: 3, state: "passed", activatedBy: { stageId: "review", attempt: 2, edge: "fail", budgetSpent: true } }],
    });
    spent.stages[1]!.next = "ship";
    spent.stages.push({ ...spent.stages[0]!, id: "ship", next: null });
    spent.runs.push({ stageId: "ship", attempts: [{ ...spent.runs[0]!.attempts[0]! }] });
    expect(mergeEligible(spent)).toBe(true);
    expect(mergeEligible(lane("skipped", { reviews: [{ n: 1, state: "skipped" }] }))).toBe(true);
    expect(mergeEligible(lane("accepted", { reviews: [{ n: 1, state: "failed", budgetSpent: true }], acceptances: [{ stageId: "review", attempt: 1 }] }))).toBe(true);
  });

  test("a completed terminal budget fix merges its delivered head when required hosted checks turn green", async () => {
    const completed = lane("terminal-spent", {
      reviews: [{ n: 1, state: "failed", budgetSpent: true }],
      builds: [{ n: 1, state: "passed", activatedBy: { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true } }],
    });
    const earlierStage = { ...completed.stages[1]!, id: "earlier-review", next: "review", onFail: null };
    completed.stages.unshift(earlierStage);
    completed.runs.unshift({ stageId: earlierStage.id, attempts: [{
      ...completed.runs[1]!.attempts[0]!, budgetSpent: undefined, state: "passed", reviewHeadSha: HEAD_B,
    }] });
    expect(mergeEligible(completed)).toBe(true);
    const h = harness({ required: ["ci"], lanes: [completed], prs: [openPr(11, { checks: [pending("ci")] })] });
    await h.run(MERGE_SETTLE_MS * 4);
    expect(h.merge(completed.id)).toMatchObject({ state: "waiting-checks", reviewedHead: HEAD_A });
    expect(h.merges()).toHaveLength(0);
    h.prs.get(11)!.checks = [green("ci"), red("optional")];
    await h.run(MERGE_POLL_MS * 2, () => h.merges().length > 0);
    expect(h.merges()).toHaveLength(1);
    expect(h.merge(completed.id)).toMatchObject({ state: "merged", mergedHead: HEAD_A });
  });

  test("a spent terminal review needs a passed fix from that review", async () => {
    const incomplete = lane("terminal-unfixed", {
      reviews: [{ n: 1, state: "failed", budgetSpent: true }],
      builds: [{ n: 1, state: "passed" }, { n: 2, state: "failed", activatedBy: { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true } }],
    });
    expect(mergeEligible(incomplete)).toBe(false);
    const h = harness({ required: ["ci"], lanes: [incomplete], prs: [openPr(11)] });
    await h.sweep();
    expect(h.merge(incomplete.id)).toBeUndefined();
    expect(h.merges()).toHaveLength(0);
  });

  test.each(["pull-request", "reviews", "required-checks", "merge-method", "mutation-lease"])("the review bar is checked again after %s before merge", async seam => {
    const h = harness({ lanes: [lane("review-moved")], prs: [openPr(11)] });
    await h.sweep(); h.advance(MERGE_SETTLE_MS + MERGE_POLL_MS);
    resetAutoMergeForTests();
    const run = h.ports.run;
    const mutate = h.ports.mutate;
    let changed = false;
    h.ports.mutate = async (...args) => {
      if (!changed && seam === "mutation-lease") {
        h.pipeline("review-moved").runs[1]!.attempts[0]!.state = "failed";
        changed = true;
      }
      return mutate(...args);
    };
    h.ports.run = async args => {
      const result = await run(args);
      const atSeam = seam === "pull-request" ? args[0] === "pr" && args[1] === "view"
        : seam === "reviews" ? args[0] === "api" && args[1]?.includes("/reviews?")
        : seam === "required-checks" ? args[0] === "api" && args[1]?.includes("/branches/")
        : seam === "merge-method" && args[0] === "repo" && args[1] === "view";
      if (!changed && atSeam) {
        h.pipeline("review-moved").runs[1]!.attempts[0]!.state = "failed";
        changed = true;
      }
      return result;
    };
    await h.sweep();
    expect(changed).toBe(true);
    expect(h.writes).toEqual([]);
    expect(h.merge("review-moved")).toMatchObject({ state: "blocked", reason: "lane has not met the review merge bar" });
  });
});

describe("writes go out as the App", () => {
  test("the merge uses the App write seam with its repository, and reads never do", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 3, () => h.merges().length > 0);
    expect(h.writes).toEqual([
      { args: ["pr", "merge", "11", "--repo", REPO, "--squash", "--author-email", fixtureNoreply, "--match-head-commit", HEAD_A], repository: REPO },
    ]);
    expect(h.merge("L1")?.state).toBe("merged");
  });

  test("negative control: with no App credential the merge blocks with the refusal and gh is given no write", async () => {
    const refusal = `Delegatus refused this GitHub write to ${REPO}: no GitHub App credential is available for it.`;
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11)] });
    h.refuseAppWrites(refusal);
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merge("L1")?.state === "blocked");
    expect(h.merge("L1")).toMatchObject({ state: "blocked", reason: refusal });
    /* `calls` is everything the fake gh was asked to do: views and reads only. */
    expect(h.merges()).toEqual([]);
    expect(h.prs.get(11)!.state).toBe("OPEN");
  });

  test("BEHIND without a refresh owner never attempts a GitHub write, even with no App credential", async () => {
    const h = harness({ lanes: [lane("L1")], prs: [openPr(11, { mergeStateStatus: "BEHIND" })] });
    h.refuseAppWrites("App write unavailable");
    await h.sweep();
    expect(h.merge("L1")?.state).toBe("blocked");
    expect(h.merge("L1")?.reason).toContain("Delegatus could not start the refresh");
    expect(h.writes).toEqual([]);
  });
});

describe("rollup reading", () => {
  test("a re-run supersedes the older run of the same name, and a pending run reads pending", () => {
    expect(rollupChecks([
      { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-09-25T06:00:00Z",
        app: { id: 7 }, checkSuite: { workflowRun: { workflow: { name: "tests" } } } },
      { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-25T06:05:00Z",
        app: { id: 7 }, checkSuite: { workflowRun: { workflow: { name: "tests" } } } },
      { __typename: "CheckRun", name: "slow", status: "IN_PROGRESS", conclusion: "", startedAt: "2026-09-25T06:05:00Z", completedAt: "0001-01-01T00:00:00Z" },
      { __typename: "StatusContext", context: "legacy", state: "ERROR" },
    ])).toEqual([
      { name: "ci", verdict: "green" },
      { name: "legacy", verdict: "red" },
      { name: "slow", verdict: "pending" },
    ]);
  });
});

test("a persistently unwritable head yields the single turn to a due peer", async () => {
  const h = harness({ lanes: [lane("first"), lane("second"), lane("third")], prs: [openPr(11), openPr(12), openPr(13)] });
  await h.sweep();
  const before = h.merge("first")!.readAt;
  const mutate = h.ports.mutate;
  h.ports.mutate = (id, change) => id === "first" ? Promise.reject(new Error("retirement pending")) : mutate(id, change);
  h.advance(MERGE_POLL_MS);
  await h.sweep();
  expect(h.merge("second")?.readAt).toBe(iso(h.now()));
  expect(h.merge("third")?.readAt).toBeNull();
  h.advance(MERGE_POLL_MS);
  await h.run(MERGE_SETTLE_MS);
  expect(h.merge("first")?.readAt).toBe(before);
  expect(h.logs.filter(line => line.includes("first: lane failed: retirement pending"))).toHaveLength(1);
  expect(h.merges().map(args => args[2])).toEqual(["12"]);
  expect(h.merge("second")?.state).toBe("merged");
});

test("a lost reservation answer permits a peer poll while preserving merge custody", async () => {
  const h = harness({ lanes: [lane("first"), lane("second")], prs: [openPr(11), openPr(12)] });
  await h.sweep();
  Object.assign(h.merge("second")!, { head: HEAD_A, lastChecks: ["ci"], headSeenAt: iso(T0) });
  h.afterMutation(async row => {
    if (row.id === "first" && row.merge?.state === "merging") throw new Error("reservation answer lost");
  });
  h.advance(MERGE_SETTLE_MS);
  await h.sweep();
  expect(h.merge("first")?.state).toBe("merging");
  expect(h.merge("second")?.readAt).toBe(iso(h.now()));
  expect(h.merges()).toEqual([]);
});

test.each(["queue", "capacity"])("an unresolved refresh at %s holds capacity while peers poll", async phase => {
  const child = lane("child");
  child.state = "provisioning";
  child.refreshOf = { pipelineId: "parent", base: MAIN_1 };
  child.cursor = { stageId: "refresh", state: "pending", input: null, activatedBy: null };
  const peer = lane("peer");
  peer.delivery = completedDelivery(peer);
  const h = harness({ lanes: [peer, child], prs: [openPr(11, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), openPr(12)] });
  let lookups = 0, starts = 0;
  const ports = { ...h.ports, pullRequestOf: (row: Pipeline) => {
    if (row.id === "child" && (++lookups > 1 || phase === "queue")) throw new Error("child lookup failed");
    return h.ports.pullRequestOf(row);
  }, startRefresh: async () => { starts++; return { error: "unexpected refresh" }; } };
  for (let pass = 0; pass < 2; pass++) {
    await sweepAutoMerge(ports);
    expect(h.merge("peer")?.readAt).toBe(iso(h.now()));
    expect(h.merge("peer")?.reason).toContain("capacity held by refresh child");
    h.advance(MERGE_POLL_MS);
  }
  expect(starts).toBe(0);
  expect(h.logs.filter(line => line.includes("child: lane failed: child lookup failed"))).toHaveLength(1);
});

test("a failing cancellation leaves its peer free and logs each failure reason once", async () => {
  const h = harness({ lanes: [lane("stuck"), lane("peer")], prs: [openPr(11), openPr(12)] });
  await h.sweep();
  h.setSetting({ enabled: false });
  const mutate = h.ports.mutate;
  let failure: unknown = new Error("pipeline attempt retirement pending; retry after recovery");
  h.ports.mutate = (id, change) => {
    if (id === "stuck" && failure) throw failure;
    return mutate(id, change);
  };
  const errors = () => h.logs.filter(line => line.includes("stuck:") && line.includes("failed"));
  await h.sweep();
  expect(h.merge("peer")?.state).toBe("cancelled");
  expect(h.merge("stuck")?.state).not.toBe("cancelled");
  await h.sweep();
  expect(errors()).toHaveLength(1);
  expect(errors()[0]).toContain("retirement pending");
  failure = "changed reason\n" + "x".repeat(1000);
  await h.sweep();
  await h.sweep();
  expect(errors()).toHaveLength(2);
  expect(errors()[1]).toContain("changed reason");
  expect(errors()[1]).not.toContain("\n");
  expect(errors()[1]!.length).toBeLessThan(512);
  const original = structuredClone(h.merge("stuck")!);
  failure = null;
  await h.sweep();
  expect(h.merge("stuck")?.state).toBe("cancelled");
  h.pipeline("stuck").merge = original;
  failure = "changed reason\n" + "x".repeat(1000);
  await h.sweep();
  expect(errors()).toHaveLength(3);
});

test("a rejected queue note cannot stop the selected lane from polling", async () => {
  const h = harness({ lanes: [lane("first"), lane("waiting")], prs: [openPr(11), openPr(12)] });
  await h.sweep();
  h.advance(MERGE_POLL_MS);
  h.merge("waiting")!.reason = null;
  const mutate = h.ports.mutate;
  h.ports.mutate = (id, change) => id === "waiting" ? Promise.reject(new Error("note unavailable")) : mutate(id, change);
  const before = h.merge("first")!.readAt;
  await h.sweep();
  expect(h.logs.some(line => line.includes("waiting:") && line.includes("note unavailable"))).toBeTrue();
  expect(h.merge("first")!.readAt).not.toBe(before);
});

test("unchanged refusal reasons log once, changes log again, and departed hot lanes are evicted", async () => {
  let rows = deepFreeze([lane("reason-a"), lane("reason-b")]);
  const logs: string[] = [];
  const size = () => (globalThis as typeof globalThis & { __llvAutoMergeAdmissionReasons?: Map<string, string> }).__llvAutoMergeAdmissionReasons?.size;
  const ports = {
    now: () => T0, loadPipelines: () => rows,
    setting: () => ({ enabled: false, changedAt: iso(T0), changedBy: "operator" as const }),
    pullRequestOf: () => null, cachedState: () => null,
    run: async () => { throw new Error("unexpected forge read"); },
    write: async () => { throw new Error("unexpected forge write"); },
    mutate: async () => { throw new Error("unexpected row write"); },
    log: (line: string) => { logs.push(line); },
  };
  await sweepAutoMerge(ports);
  await sweepAutoMerge(ports);
  expect(logs).toHaveLength(2);
  expect(size()).toBe(2);
  expect(logs.every(line => line.includes("not admitted:"))).toBe(true);
  rows = deepFreeze([{ ...rows[0]!, hiddenAt: iso(T0) }, rows[1]!]);
  await sweepAutoMerge(ports);
  expect(logs).toHaveLength(3);
  expect(logs.at(-1)).toContain("reason-a: not admitted: lane is hidden");
  // Keeping the ids but reopening them must evict their completed-lane reasons.
  rows = deepFreeze(rows.map(row => ({ ...row, state: "running" as const })));
  await sweepAutoMerge(ports);
  expect(size()).toBe(0);
  rows = deepFreeze([lane("reason-a"), lane("reason-b")]);
  await sweepAutoMerge(ports);
  expect(logs).toHaveLength(5);
  rows = [];
  await sweepAutoMerge(ports);
  expect(size()).toBe(0);
  rows = deepFreeze([lane("reason-a")]);
  await sweepAutoMerge(ports);
  expect(logs).toHaveLength(6);
});

test("a restarted merge process reports its first refusal once with recreated scheduler ports", async () => {
  const script = `
    const { productionAutoMergePorts, sweepAutoMerge } = await import("./src/lib/forge/autoMerge");
    const lanes = JSON.parse(process.env.MERGE_FIXTURE);
    const ports = () => productionAutoMergePorts({
      loadPipelines: () => lanes, now: () => ${T0},
      setting: project => {
        if (project === "throws") throw new Error("setting unavailable");
        return { enabled: false, changedAt: "${iso(T0)}", changedBy: "operator" };
      },
      pullRequestOf: () => null, hasPublishedPrototype: () => false,
      run: async () => { throw new Error("unexpected forge read"); },
      mutate: async () => { throw new Error("unexpected row write"); },
      log: line => console.log(line),
    });
    await sweepAutoMerge(ports());
    await sweepAutoMerge(ports());
  `;
  const observations: string[][] = [];
  for (let restart = 0; restart < 2; restart++) {
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, MERGE_FIXTURE: JSON.stringify([lane("reason-restart"), { ...lane("error-restart"), project: "throws" }]) },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, err }).toEqual({ exit: 0, err: "" });
    observations.push(out.trim().split("\n"));
  }
  expect(observations[0]).toHaveLength(2);
  expect(observations[0]![0]).toContain("reason-restart: not admitted:");
  expect(observations[0]![1]).toContain("error-restart:");
  expect(observations[0]![1]).toContain("setting unavailable");
  expect(observations[1]).toEqual(observations[0]);
});


describe("merge queue stall recovery", () => {
  test("a returning conflicting draft and paused refreshes yield every poll across restart", async () => {
    const file = process.env.MERGE_POLL_FIXTURE;
    const count = 32;
    const lanes = Array.from({ length: count + 4 }, (_, i) => {
      const row = lane(`poll-${i}`, { closedAt: T0 - 1000 + i });
      if (i === 0) {
        row.delivery = completedDelivery(row);
        row.baseBranch = "main";
        row.publishedCommit = HEAD_A;
      }
      if (i >= count) {
        row.state = "paused";
        row.refreshOf = { pipelineId: `original-${i}`, base: MAIN_1 };
      }
      return row;
    });
    const prs = lanes.map((_, i) => openPr(11 + i, i === 0
      ? { isDraft: true, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }
      : i === 2 ? { state: "MERGED" } : i === 3 ? { state: "CLOSED" }
      : i === 1 ? {} : { checks: [pending("ci")] }));
    const h = harness({ lanes: file ? JSON.parse(fs.readFileSync(file, "utf8")) : lanes, prs, required: ["ci"] });
    const run = h.ports.run;
    h.ports.run = async args => {
      // The forge changes the PR back to draft between ready confirmation and polling.
      if (args[1] === "view" && args[2] === "11") h.prs.get(11)!.isDraft = true;
      return run(args);
    };
    const split = 5;
    if (file) h.advance(split * MERGE_POLL_MS);
    for (let turn = file ? split : 0; turn < (file ? count : split); turn++) {
      await h.sweep();
      if (!turn) Object.assign(h.merge("poll-1")!, { head: HEAD_A, lastChecks: ["ci"], headSeenAt: iso(T0 - MERGE_SETTLE_MS) });
      h.advance(MERGE_POLL_MS);
    }
    if (!file) {
      expect(h.merge("poll-1")?.state).toBe("merged");
      expect(h.merges().map(args => args[2])).toEqual(["12"]);
      expect(h.merge("poll-2")).toMatchObject({ state: "merged", by: "outside" });
      expect(h.merge("poll-3")).toMatchObject({ state: "blocked", reason: MERGE_REASONS.closed });
      const snapshot = path.join(sandbox, "poll.json");
      fs.writeFileSync(snapshot, JSON.stringify(h.ports.loadPipelines()));
      const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t", "a returning conflicting draft"], {
        env: { ...process.env, MERGE_POLL_FIXTURE: snapshot }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, out + err).toBe(0);
      expect(err).toContain("1 pass");
      return;
    }
    expect(lanes.slice(0, count).filter(row => !h.merge(row.id)?.readAt).map(row => row.id)).toEqual([]);
    expect(h.merges()).toEqual([]);
  });

  for (const slots of [1, 2]) test(`a returning draft yields the merge after refreshes end with ${slots} slots`, async () => {
    const snapshot = process.env.MERGE_AFTER_REFRESH;
    const draft = lane("draft");
    draft.delivery = completedDelivery(draft);
    draft.baseBranch = "main";
    draft.publishedCommit = HEAD_A;
    const paused = lane("paused");
    paused.state = "paused";
    paused.refreshOf = { pipelineId: "original", base: MAIN_1 };
    const h = harness({
      lanes: snapshot ? JSON.parse(fs.readFileSync(snapshot, "utf8")) : [draft, lane("ready", { closedAt: T0 }), paused],
      prs: [openPr(11, { isDraft: true, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), openPr(12), openPr(13)],
      required: ["ci"],
    });
    Object.assign(h.ports, { refreshConcurrency: slots });
    const run = h.ports.run;
    h.ports.run = async args => {
      if (args[1] === "view" && args[2] === "11") h.prs.get(11)!.isDraft = true;
      return run(args);
    };
    h.afterMutation(async () => { h.advance(1); });
    if (snapshot) {
      h.advance(MERGE_POLL_MS);
      await h.run(6 * MERGE_POLL_MS);
      expect(h.merges().map(args => args[2])).toEqual(["12"]);
      expect(h.merge("ready")?.state).toBe("merged");
      expect(h.merge("draft")?.state).toBe("blocked");
      return;
    }
    await h.sweep();
    expect(h.merges()).toEqual([]);
    h.pipeline("paused").state = "closed";
    const file = path.join(sandbox, `after-refresh-${slots}.json`);
    fs.writeFileSync(file, JSON.stringify(h.ports.loadPipelines()));
    const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t",
      `a returning draft yields the merge after refreshes end with ${slots} slots`], {
      env: { ...process.env, MERGE_AFTER_REFRESH: file }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, out + err).toBe(0);
    expect(err).toContain("1 pass");
  });

  test("rotated reads name the selected peer, then use neutral text when no read is due", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("first"), lane("next", { closedAt: T0 })],
      prs: [openPr(11), openPr(22)] });
    await h.sweep();
    const first = h.merge("first")!;
    first.updates.push({ base: MAIN_1, head: HEAD_A, requestedAt: iso(T0) });
    Object.assign(first, { state: "queued", reason: null, nextReadAt: iso(T0 + MERGE_POLL_MS) });
    h.merge("next")!.nextReadAt = null;
    await h.sweep();
    expect(h.merge("first")?.reason).toBe("queued behind PR #22 (pipeline next)");
    await h.sweep();
    expect(h.merge("first")?.reason).toBe("waiting for merge readiness poll");
  });

  test("a retried hold merges old successful duplicate contexts and lets its peer advance", async () => {
    const h = harness({ required: ["privacy-tracker-audit"], lanes: [lane("old"), lane("peer", { closedAt: T0 })],
      prs: [openPr(11, { checks: [green("privacy-tracker-audit"), green("privacy-tracker-audit")]
        .map(check => ({ ...check, startedAt: iso(T0 - MERGE_WAIT_LIMIT_MS * 2) })) }), openPr(22, { checks: [green("privacy-tracker-audit")] })] });
    await h.sweep();
    Object.assign(h.merge("old")!, { state: "waiting-checks", attempts: 1, head: HEAD_A,
      headSeenAt: iso(T0 - MERGE_SETTLE_MS), nextReadAt: null, lastChecks: ["privacy-tracker-audit", "privacy-tracker-audit"] });
    await h.sweep();
    expect(h.merge("old")?.state).toBe("merged");
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merges().map(args => args[2])).toEqual(["11", "22"]);
  });

  test("an expired hold overrides a future poll, logs its release, and frees the next lane", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("old"), lane("peer", { closedAt: T0 })],
      prs: [openPr(11, { checks: [pending("ci")] }), openPr(22)] });
    await h.sweep();
    Object.assign(h.merge("old")!, { head: HEAD_A, headSeenAt: iso(T0 - MERGE_WAIT_LIMIT_MS + 1),
      lastChecks: ["ci"], state: "waiting-checks", nextReadAt: iso(T0 + MERGE_WAIT_LIMIT_MS) });
    await h.sweep();
    expect(h.merge("old")?.state).toBe("waiting-checks");
    h.advance(1);
    await h.sweep();
    expect(h.merge("old")).toMatchObject({ state: "blocked", reason: `${MERGE_REASONS.checksTimeout}: waiting for ci` });
    expect(h.logs.some(line => line.includes("old:") && line.includes(MERGE_REASONS.checksTimeout))).toBe(true);
    await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS);
    expect(h.merges().map(args => args[2])).toEqual(["22"]);
  });

  test("holds and queued peers log once across recreated ports, changed reasons log again, and evictions are bounded", async () => {
    const h = harness({ required: ["ci"], lanes: [lane("old"), lane("peer", { closedAt: T0 })],
      prs: [openPr(11, { checks: [pending("ci")] }), openPr(22)] });
    await h.sweep();
    expect(h.logs.some(line => line.includes("old:") && line.includes("waiting-checks") && line.includes("ci"))).toBe(true);
    expect(h.logs.some(line => line.includes("peer:") && line.includes("queued behind PR #11 (pipeline old)"))).toBe(true);
    const count = h.logs.length;
    await sweepAutoMerge({ ...h.ports });
    expect(h.logs).toHaveLength(count);
    h.advance(MERGE_POLL_MS);
    await sweepAutoMerge({ ...h.ports });
    expect(h.logs).toHaveLength(count);
    h.pipeline("old").hiddenAt = iso(h.now());
    await h.sweep();
    expect(h.logs.at(-1)).toContain("old: skipped: lane is hidden");
    const hiddenCount = h.logs.length;
    h.advance(MERGE_POLL_MS);
    await h.sweep();
    expect(h.logs).toHaveLength(hiddenCount);
    const host = globalThis as typeof globalThis & { __llvAutoMergeLaneReasons?: Map<string, string> };
    expect(host.__llvAutoMergeLaneReasons?.size).toBe(2);
    h.ports.loadPipelines = () => [];
    await h.sweep();
    expect(host.__llvAutoMergeLaneReasons?.size).toBe(0);
  });
});


test.each(["CLEAN", "unreadable"])("an overdue hold reconciles %s before releasing its slot", async status => {
  const h = harness({ required: ["ci"], lanes: [lane("overdue")], prs: [openPr(11)] });
  await h.sweep();
  Object.assign(h.merge("overdue")!, { state: "waiting-checks", head: HEAD_A,
    headSeenAt: iso(T0 - MERGE_WAIT_LIMIT_MS), lastChecks: ["ci"], nextReadAt: iso(T0 + MERGE_WAIT_LIMIT_MS) });
  if (status === "unreadable") h.ports.run = async () => { throw new Error("fixture read unavailable"); };
  else h.prs.get(11)!.mergeStateStatus = status;
  await h.sweep();
  expect(h.merge("overdue")?.state).toBe(status === "CLEAN" ? "merged" : status === "unreadable" ? "waiting-checks" : "blocked");
  if (status === "unreadable") expect(h.merge("overdue")).toMatchObject({
    reason: "GitHub read failed: details withheld for privacy", readFailures: 1, nextReadAt: iso(T0 + MERGE_POLL_MS),
  });
  expect(h.updates()).toHaveLength(0);
  expect(h.merges()).toHaveLength(status === "CLEAN" ? 1 : 0);
});

test("an overdue behind head reports a missing refresh owner", async () => {
  const h = harness({ lanes: [lane("overdue")], prs: [openPr(11)] });
  await h.sweep();
  Object.assign(h.merge("overdue")!, { head: HEAD_A, headSeenAt: iso(T0 - MERGE_WAIT_LIMIT_MS),
    lastChecks: ["ci"], nextReadAt: null });
  h.prs.get(11)!.mergeStateStatus = "BEHIND";
  await h.sweep();
  expect(h.merge("overdue")).toMatchObject({ state: "blocked", headSeenAt: null,
    reason: "Delegatus could not start the refresh: the PR is behind its base and has no eligible delivery refresh" });
  expect(h.writes).toEqual([]);
});

test("an expired read cannot block a retry that arrives while the forge read is awaited", async () => {
  const h = harness({ required: ["ci"], lanes: [lane("racing")], prs: [openPr(11, { checks: [pending("ci")] })] });
  await h.sweep();
  Object.assign(h.merge("racing")!, { state: "waiting-checks", head: HEAD_A,
    headSeenAt: iso(T0 - MERGE_WAIT_LIMIT_MS), lastChecks: ["ci"] });
  const run = h.ports.run;
  h.ports.run = async args => {
    await Promise.resolve();
    Object.assign(h.merge("racing")!, { attempts: 1, state: "queued", head: null, headSeenAt: null, lastChecks: null });
    return run(args);
  };
  await h.sweep();
  expect(h.merge("racing")).toMatchObject({ state: "queued", attempts: 1, headSeenAt: null });
  expect(h.merges()).toHaveLength(0);
  expect(h.logs.some(line => line.includes(MERGE_REASONS.checksTimeout))).toBe(false);
});

test("merge diagnostics flatten and bound reasons, deduplicate, and evict reopened lanes", async () => {
  const h = harness({ lanes: [lane("bounded")], prs: [openPr(11)] });
  await h.sweep();
  Object.assign(h.merge("bounded")!, { state: "blocked", reason: "first\nsecond\r\n" + "x".repeat(1000) });
  await h.sweep();
  const line = h.logs.at(-1)!;
  expect(line).toStartWith("[auto merge] bounded: blocked: first second ");
  expect(line.split(/[\r\n]/)).toHaveLength(1);
  expect(line.length).toBe("[auto merge] bounded: ".length + 400);
  const count = h.logs.length;
  await h.sweep();
  expect(h.logs).toHaveLength(count);
  h.pipeline("bounded").state = "running";
  await h.sweep();
  expect((globalThis as typeof globalThis & { __llvAutoMergeLaneReasons?: Map<string, string> }).__llvAutoMergeLaneReasons?.size).toBe(0);
});


test("closed uncertain merge receipts are bounded and ordered by durable due time", async () => {
  const records = Array.from({ length: 10 }, (_, n) => lane(`receipt-${String(n).padStart(2, "0")}`));
  const h = harness({ lanes: records, prs: records.map((_, n) => openPr(n + 11)) });
  await h.sweep();
  for (const [n, record] of records.entries()) {
    const live = h.pipeline(record.id);
    live.state = "closed"; live.hiddenAt = iso(T0);
    Object.assign(live.merge!, { state: "blocked", effectUncertain: true, nextReadAt: iso(T0 - (10 - n) * MERGE_POLL_MS) });
  }
  const initialCalls = h.calls.length;
  const reads = () => h.calls.slice(initialCalls).filter(args => args[0] === "pr" && args[1] === "view");
  await h.sweep();
  expect(reads()).toHaveLength(8);
  expect(h.merges()).toHaveLength(0);
  expect(h.merge(records[8]!.id)!.readAt).toBeNull();
  const before = reads().length;
  h.advance(MERGE_POLL_MS);
  resetAutoMergeForTests();
  await h.sweep();
  const resumed = reads().slice(before);
  expect(resumed).toHaveLength(8);
  expect(resumed.slice(0, 2).map(args => args[2])).toEqual(["19", "20"]);
  for (const pr of h.prs.values()) pr.state = "MERGED";
  for (let n = 0; n < 2; n++) { h.advance(MERGE_POLL_MS); await h.sweep(); }
  expect(records.every(record => h.merge(record.id)?.state === "merged" && !h.merge(record.id)?.effectUncertain)).toBe(true);
  expect(h.merges()).toHaveLength(0);
});


test.each(["UNKNOWN", "", "UNRECOGNIZED"])("uncertain merge receipt retains paced custody for an invalid forge state: %s", async state => {
  const record = lane("unreadable-state");
  const h = harness({ lanes: [record], prs: [openPr(11)] });
  await h.sweep();
  Object.assign(h.pipeline(record.id).merge!, { state: "blocked", effectUncertain: true, nextReadAt: null });
  Object.assign(h.prs.get(11)!, { state, mergeStateStatus: "BEHIND" });
  const calls = h.calls.length;
  await h.sweep();
  expect(h.merge(record.id)).toMatchObject({ state: "blocked", effectUncertain: true, nextReadAt: iso(h.now() + MERGE_POLL_MS) });
  expect(h.calls.slice(calls).map(args => args.slice(0, 2))).toEqual([["pr", "view"]]);
  expect(h.writes).toHaveLength(0);
});

test("a held screenshot sweep leaves merges and task finishes free and keeps one slot", async () => {
  const completed = lane("frames-owner"); completed.taskIds = ["task-1"]; completed.finishesTaskIds = ["task-1"];
  const h = harness({ lanes: [completed], prs: [openPr(11)], tasks: ["task-1"] });
  const critic = lane("frames-critic");
  critic.delivery = completedDelivery(critic); critic.delivery.target = { ...critic.delivery.target, remote: `https://github.com/${REPO}.git`, pr: 12 };
  critic.state = "needs_decision";
  critic.stages[0]!.effectiveRole = { ...critic.stages[0]!.effectiveRole, roleId: "visual-critic" };
  critic.runs = [{ stageId: critic.stages[0]!.id, attempts: [{ ...critic.runs[0]!.attempts[0]!, state: "passed", completedAt: iso(T0 + 1),
    effectiveRole: critic.stages[0]!.effectiveRole, verdict: { status: "pass" } }] }];
  const store = statePath("pull-request-frames.json");
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, JSON.stringify({ version: 1, since: iso(T0), lanes: {} }));
  let release!: () => void, entered!: () => void, reads = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const host = globalThis as typeof globalThis & { __llvAutoMergeRunning?: Promise<unknown> | null; __llvPostMergeRunning?: Promise<unknown> | null; __llvIssueDeliveryRunning?: Promise<unknown> | null; __llvPullRequestFramesRunning?: Promise<unknown> | null };
  const ports = { ...h.ports, prepareRead: async () => {}, loadPipelines: () => [...h.ports.loadPipelines(), critic],
    exec: async () => { throw new Error("unexpected screenshot write"); },
    run: async (args: string[]) => {
      if (args.at(-1) !== "number,state,body,autoMergeRequest") return h.ports.run(args);
      reads++; entered(); await held; throw new Error("screenshot read unavailable");
    } };
  try {
    scheduleAutoMerge(ports); const owner = host.__llvPullRequestFramesRunning;
    await started; await host.__llvAutoMergeRunning;
    for (let cycle = 0; cycle < 8 && h.taskStatus("task-1") !== "done"; cycle++) {
      h.advance(MERGE_SETTLE_MS + MERGE_POLL_MS); scheduleAutoMerge(ports); await host.__llvAutoMergeRunning;
    }
    expect(h.merges()).toHaveLength(1);
    expect(h.taskStatus("task-1")).toBe("done");
    expect(host.__llvPullRequestFramesRunning).toBe(owner); expect(reads).toBe(1);
  } finally {
    release(); await host.__llvPullRequestFramesRunning; await host.__llvIssueDeliveryRunning; await host.__llvAutoMergeRunning; await host.__llvPostMergeRunning;
    fs.rmSync(store, { force: true });
  }
});

test("held issue delivery owns one slot while later merge and task finish cycles complete", async () => {
  const completed = lane("issue-owner"); completed.taskIds = ["task-1", "task-2"];
  const h = harness({ lanes: [completed], prs: [openPr(11)], tasks: ["task-1", "task-2"] });
  await h.run(MERGE_SETTLE_MS + MERGE_POLL_MS * 2, () => h.merges().length > 0);
  h.pipeline("issue-owner").workLinks = [{ repository: REPO, number: 7, kind: "issue", addedAt: iso(T0), addedBy: "agent" }];
  h.pipeline("issue-owner").finishesTaskIds = ["task-1"];
  let release!: () => void; let entered!: () => void; let issueReads = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const host = globalThis as typeof globalThis & { __llvAutoMergeRunning?: Promise<unknown> | null; __llvPostMergeRunning?: Promise<unknown> | null; __llvIssueDeliveryRunning?: Promise<unknown> | null };
  const ports = { ...h.ports, prepareRead: async () => {}, issueDelivery: {
    repositoryOf: () => REPO, since: () => iso(T0 - 1), loadTasks: () => [],
    cache: () => ({ data: { schemaVersion: 1 as const, repositories: {} }, view: { repository: () => null } }),
    run: async () => { issueReads++; entered(); await held; throw new Error("issue read unavailable"); },
  } };
  try {
    scheduleAutoMerge(ports); const owner = host.__llvIssueDeliveryRunning;
    await started; await host.__llvAutoMergeRunning;
    expect(h.taskStatus("task-1")).toBe("done");
    h.pipeline("issue-owner").finishesTaskIds!.push("task-2"); h.advance(60_000);
    scheduleAutoMerge(ports); await host.__llvAutoMergeRunning;
    expect(h.taskStatus("task-2")).toBe("done");
    expect(host.__llvIssueDeliveryRunning).toBe(owner); expect(issueReads).toBe(1);
  } finally {
    release(); await host.__llvIssueDeliveryRunning; await host.__llvAutoMergeRunning; await host.__llvPostMergeRunning;
  }
});

describe("merge withdrawal", () => {
  function ownedLane() {
    const record = lane("withdrawn");
    record.delivery = completedDelivery(record);
    return record;
  }

  test.each(["closed", "successor", "completed-successor", "comparison", "foreign-owner"] as const)(
    "%s withdraws a retained queue entry before forge work", async change => {
      const h = harness({ lanes: [ownedLane()], prs: [openPr(11)] });
      await h.sweep();
      const record = h.pipeline("withdrawn");
      if (change === "closed") record.state = "closed";
      else if (change === "comparison") record.delivery!.disposition = "comparison";
      else if (change === "foreign-owner") record.delivery!.ownerId = "successor";
      else {
        const successor = ownedLane();
        successor.id = "successor";
        successor.state = change === "successor" ? "running" : "completed";
        successor.delivery = { ...successor.delivery!, ownerId: successor.id, epoch: 2, active: change === "successor" };
        const load = h.ports.loadPipelines;
        h.ports.loadPipelines = () => [...load(), successor];
      }
      const reads = h.calls.length;
      h.advance(MERGE_SETTLE_MS);
      await h.sweep();
      expect(h.merge(record.id)).toMatchObject({ state: "cancelled", nextReadAt: null });
      expect(h.calls.slice(reads)).toEqual([]);
      expect(h.writes).toHaveLength(0);
      const stamp = h.merge(record.id)!.updatedAt;
      let writes = 0;
      const mutate = h.ports.mutate;
      h.ports.mutate = async (id, change) => { if (id === record.id) writes += 1; return mutate(id, change); };
      await h.sweep();
      expect(writes).toBe(0);
      expect(h.merge(record.id)!.updatedAt).toBe(stamp);
    });

  test.each(["pr", "reviews", "contexts", "declaration", "method", "reservation"] as const)(
    "delivery loss after awaiting %s prevents dispatch", async boundary => {
      const h = harness({
        ...(boundary === "declaration" ? {
          rulesRefusal: "gh: Upgrade to GitHub Pro or make this repository public (HTTP 403)",
          declaredChecks: '{"requiredChecks":["ci"]}',
        } : {}),
        lanes: [ownedLane()], prs: [openPr(11)],
      });
      await h.sweep();
      h.advance(MERGE_SETTLE_MS);
      resetAutoMergeForTests();
      let revoked = false;
      const revoke = () => { revoked = true; h.pipeline("withdrawn").delivery!.ownerId = "successor"; };
      const run = h.ports.run;
      h.ports.run = async args => {
        const result = await run(args);
        if (boundary === "pr" && args[0] === "pr" && args[1] === "view"
          || boundary === "reviews" && args[1]?.includes("/reviews")
          || boundary === "contexts" && args[1]?.includes("/branches/")
          || boundary === "declaration" && args[1]?.includes("/contents/")
          || boundary === "method" && args[0] === "repo") revoke();
        return result;
      };
      if (boundary === "reservation") h.afterMutation(async record => {
        if (record.merge?.state === "merging") { await Promise.resolve(); revoke(); }
      });
      await h.sweep();
      expect(revoked).toBe(true);
      expect(h.writes).toHaveLength(0);
      expect(h.merges()).toHaveLength(0);
      await h.sweep();
      expect(h.merge("withdrawn")).toMatchObject({ state: "cancelled", nextReadAt: null });
    });

  test.each(["unchanged", "closed", "successor", "epoch", "target", "missing", "cleared-receipt", "replaced-receipt"] as const)(
    "the writer rechecks %s delivery after credential acquisition", async change => {
      const h = harness({ lanes: [ownedLane()], prs: [openPr(11)] });
      await h.sweep();
      h.advance(MERGE_SETTLE_MS);
      const write = h.ports.write;
      h.ports.write = async (args, repository, beforeDispatch) => {
        await Promise.resolve();
        const record = h.pipeline("withdrawn");
        if (change === "closed") record.state = "closed";
        if (change === "successor") record.delivery!.ownerId = "successor";
        if (change === "epoch") record.delivery!.epoch += 1;
        if (change === "target") record.delivery!.target.branch = "refs/heads/replacement";
        if (change === "missing") h.ports.loadPipelines = () => [];
        if (change === "cleared-receipt") delete record.merge;
        if (change === "replaced-receipt") record.merge = { ...record.merge!, updatedAt: iso(h.now() + 1_000) };
        return write(args, repository, beforeDispatch);
      };
      await h.sweep();
      expect(h.writes).toHaveLength(change === "unchanged" ? 1 : 0);
      expect(h.merges()).toHaveLength(change === "unchanged" ? 1 : 0);
      if (change === "cleared-receipt") expect(h.merge("withdrawn")).toBeUndefined();
      if (change === "replaced-receipt") expect(h.merge("withdrawn")).toMatchObject({ state: "merging", updatedAt: iso(h.now() + 1_000) });
    });
});

test("idle discovery reads phase indexes without asking for the full board", async () => {
  const h = harness({ lanes: [], prs: [] });
  const selected: string[] = [];
  const ports = {
    ...h.ports,
    selectPipelines: async (kind: string) => { selected.push(kind); return []; },
    loadPipelines: () => { throw new Error("unexpected full list"); },
  };
  await sweepAutoMerge(ports);
  await sweepTaskFinishes(ports);
  expect(selected).toEqual(["admission", "queue", "finishes"]);
});
