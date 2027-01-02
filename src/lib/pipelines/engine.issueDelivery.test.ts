import "./engineEnvironment.fixture";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import crypto from "node:crypto";
import { boardTask, BUILD_ONLY, createPipelineFromRequest, harness, loadPipelines, ORIGIN_MAIN_SHA, rawPatchPipeline, savePipelines, saveTasks } from "./engine.fixture";
import { buildPipeline, createPipelineWithDelivery, findPipelineRecord, hasLaterArchivedDeliveryOwner, loadPipelinesForTasks, withPipelineMutation } from "./store";
import { emptyRepositoryEntry, forgeViewOf, type ForgeCacheFile } from "@/lib/forge/cache";
import { sweepIssueDelivery, type IssueDeliveryPorts } from "@/lib/forge/issueDelivery";
import { lanePullRequest, pipelineRepository } from "@/lib/forge/resolve";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { loadTasksByIds } from "@/lib/tasks/store";

const REPO = "acme/widgets";
const REMOTE = `https://github.com/${REPO}.git`;
const BRANCH = "refs/heads/pipeline/widget-controller";
const ISSUE = 7101;
const PR = 7102;
const CREATED = "2026-11-24T11:42:02.000Z";
const LANDED = "2026-11-24T12:52:28.000Z";

let ids: ReturnType<typeof spyOn<typeof crypto, "randomUUID">>;
beforeEach(() => {
  let nextId = 0;
  ids = spyOn(crypto, "randomUUID").mockImplementation(() => `${(++nextId).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`);
  setSystemTime(new Date(CREATED));
});
afterEach(() => {
  ids.mockRestore();
  setSystemTime();
});

test.each(["inherited", "legacy", "task-only", "explicit-part", "explicit-full", "immediate-owner", "named-pr-without-input", "comparison-shadow"] as const)(
  "successor issue delivery uses %s intent through the store and merge sweep",
  async (scenario) => {
    const { ports } = harness();
    const exec = ports.exec;
    ports.exec = (command, args, ...options) => command === "git" && args[0] === "remote" && args[1] === "get-url"
      ? Promise.resolve({ code: 0, stdout: `${REMOTE}\n`, stderr: "" })
      : exec(command, args, ...options);
    ports.now = () => CREATED;
    const task = boardTask("widget-controller");
    const issueLink = { repository: REPO, number: ISSUE, kind: "issue", addedAt: CREATED, addedBy: "agent" } as const;
    task.workLinks = [issueLink];
    saveTasks([task]);

    const predecessor = buildPipeline({ id: "previous", task: "Plan widget controller work", taskIds: [task.id],
      project: task.project, repoDir: "/repo", stages: [], srcPath: null, srcConversationId: null, now: "2026-11-24T09:45:23.000Z" });
    predecessor.state = "closed";
    predecessor.closedAt = "2026-11-24T11:41:42.000Z";
    if (scenario !== "task-only") predecessor.workLinks = [{ ...issueLink, ...(scenario === "explicit-part" ? { part: true } : {}) }];
    predecessor.delivery = {
      target: { repository: projectIdentityFromRemote(REMOTE, "/repo")!.project, remote: REMOTE, branch: BRANCH, pr: PR },
      disposition: "owner", publish: "disabled", ownerId: predecessor.id, epoch: 2, active: false, journal: [],
    };
    const history = [predecessor];
    if (scenario === "comparison-shadow") {
      const comparison = buildPipeline({ id: "a-comparison", task: "Retained comparison", taskIds: [task.id],
        project: task.project, repoDir: "/repo", stages: [], srcPath: null, srcConversationId: null, now: "2026-11-24T08:30:00.000Z" });
      comparison.workLinks = [];
      comparison.state = "closed";
      comparison.closedAt = comparison.createdAt;
      savePipelines([predecessor]);
      await createPipelineWithDelivery(comparison, predecessor.delivery.target, true);
      history.unshift(comparison);
    }
    if (scenario === "immediate-owner") {
      const firstOwner = buildPipeline({ id: "first-owner", task: predecessor.task, taskIds: [task.id],
        project: task.project, repoDir: "/repo", stages: [], srcPath: null, srcConversationId: null, now: "2026-11-24T08:00:00.000Z" });
      firstOwner.state = "closed";
      firstOwner.closedAt = predecessor.closedAt;
      firstOwner.workLinks = [{ ...issueLink, number: ISSUE - 1 }];
      firstOwner.delivery = { ...predecessor.delivery, ownerId: firstOwner.id, epoch: 1 };
      history.unshift(firstOwner);
    }
    savePipelines(history);
    if (scenario === "immediate-owner") {
      expect(loadPipelinesForTasks([task.id]).map(lane => lane.id)).toEqual(history.map(lane => lane.id));
    }

    const full = scenario === "explicit-full";
    const designTask = ["immediate-owner", "named-pr-without-input", "comparison-shadow"].includes(scenario)
      ? `#${PR}: Revise the widget controller design` : `Design document #${PR}: final revision`;
    const created = await createPipelineFromRequest({
      task: full ? "Complete the widget controller" : designTask,
      spec: full ? "Deliver the remaining implementation." : "Deliver the design. Implementation follows separately.",
      taskIds: [task.id], repoDir: "/repo", baseRef: ORIGIN_MAIN_SHA, autoStart: false, stages: BUILD_ONLY as never,
      delivery: { branch: BRANCH, ...(["named-pr-without-input", "comparison-shadow"].includes(scenario) ? {} : { pr: PR }) },
    }, ports);
    if (!created.pipeline) throw new Error(created.error);
    const id = created.pipeline.id;
    const current = () => findPipelineRecord(id)!;
    const creation = current();
    expect(creation.delivery).toMatchObject({ epoch: 3, disposition: "owner", target: { branch: BRANCH, pr: PR } });
    expect(creation.workLinks ?? []).toEqual(scenario === "task-only" ? [] : [{ ...issueLink, part: true }]);

    if (scenario === "explicit-part" || scenario === "explicit-full") {
      const part = scenario === "explicit-part";
      const patched = await rawPatchPipeline(id, { action: "attach-link", link: ISSUE, kind: "issue", part }, ports);
      expect(patched.pipeline?.workLinks).toEqual([{ ...issueLink, part }]);
      const kept = await rawPatchPipeline(id, { action: "attach-link", link: ISSUE, kind: "issue" }, ports);
      expect(kept.unchanged).toBe(true);
      expect(current().workLinks).toEqual([{ ...issueLink, part }]);
    }
    const landed = current();
    landed.state = "completed";
    landed.cursor = null;
    landed.closedAt = LANDED;
    if (scenario === "legacy") {
      landed.workLinks = [issueLink];
      landed.issueDelivery = [{ repository: REPO, number: ISSUE, pr: PR, at: LANDED,
        state: "pending", mode: "close", retryAt: "2026-11-24T13:00:00.000Z" }];
    }
    savePipelines([...history, landed]);

    const data: ForgeCacheFile = { schemaVersion: 1, repositories: { [REPO]: emptyRepositoryEntry() } };
    data.repositories[REPO]!.prs[String(PR)] = {
      url: `https://github.com/${REPO}/pull/${PR}`, state: "merged", headRefName: BRANCH.slice("refs/heads/".length),
      createdAt: CREATED, checkedAt: LANDED, mergedAt: LANDED, closes: [], title: "Widget controller",
    };
    const issue = { state: "open", state_reason: null as string | null };
    const route = `repos/${REPO}/issues/${ISSUE}`;
    const writes: string[][] = [];
    const reads: string[][] = [];
    const title = "Widget controller";
    // The task holds the issue link in every scenario; the sweep has no task
    // port (#4928), and this one is offered to catch a read that comes back.
    const fakeForge: IssueDeliveryPorts & { loadTasks: typeof loadTasksByIds } = {
      now: () => Date.parse(LANDED) + 1000, since: () => CREATED,
      loadPipelines, loadTasks: loadTasksByIds, repositoryOf: pipelineRepository,
      loadTaskHistory: loadPipelinesForTasks, hasArchivedOwner: hasLaterArchivedDeliveryOwner,
      pullRequestOf: lanePullRequest, cache: () => ({ data, view: forgeViewOf(data) }),
      mutate: (laneId, change) => withPipelineMutation(async (lanes, persist) => {
        const live = lanes.find(lane => lane.id === laneId);
        if (!live || !change(live)) return false;
        await persist();
        return true;
      }),
      inspectTitle: async () => true,
      run: async args => {
        reads.push(args);
        if (args[1] === `repos/${REPO}/pulls/${PR}`) return JSON.stringify({
          number: PR, state: "closed", merged_at: LANDED, base: { ref: "main", repo: { default_branch: "main" } }, title,
        });
        if (args[1] === route) return JSON.stringify(issue);
        if (args[1]?.startsWith(`${route}/comments?`)) return "[]";
        throw new Error("Unexpected fake forge read");
      },
      write: async (args, repository, before) => {
        before?.();
        expect(repository).toBe(REPO);
        writes.push(args);
        if (args[1] === route && args.includes("state=closed")) {
          issue.state = "closed";
          issue.state_reason = "completed";
        }
        return "{}";
      },
    };
    const note = full ? `Landed in #${PR}.` : `Part of this issue landed in #${PR}: ${title}`;
    await sweepIssueDelivery(fakeForge);
    if (scenario === "task-only") {
      // An issue that only sits on the board task is delivered by neither lane.
      expect([reads, writes]).toEqual([[], []]);
      expect(current().issueDelivery).toBeUndefined();
      expect(findPipelineRecord(predecessor.id)?.issueDelivery).toBeUndefined();
      return;
    }
    expect(writes).toEqual([
      ["api", `${route}/comments`, "--method", "POST", "-f", `body=${note}`],
      ...(full ? [["api", route, "--method", "PATCH", "-f", "state=closed", "-f", "state_reason=completed"]] : []),
    ]);
    expect(issue.state).toBe(full ? "closed" : "open");
    expect(current().issueDelivery).toMatchObject([{ number: ISSUE, pr: PR, mode: full ? "close" : "part", state: full ? "closed" : "noted" }]);
    expect(findPipelineRecord(predecessor.id)?.issueDelivery).toMatchObject([{ number: ISSUE, pr: PR, state: "skipped" }]);
    const io = [reads.length, writes.length];
    await sweepIssueDelivery(fakeForge);
    expect([reads.length, writes.length]).toEqual(io);
  },
);
