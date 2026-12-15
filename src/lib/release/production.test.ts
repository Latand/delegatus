import { afterEach, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { changesSinceRelease, createReleasePipeline, latestReleaseTag, releaseControllerForSources, supersedingReleaseTag } from "./production";
import { createPipelineFromRequest, type PipelinePorts } from "@/lib/pipelines/engine";
import { pipelineRoleLookup } from "@/lib/pipelines/roles";
import { loadPipelines, pipelineDeliveryLookup } from "@/lib/pipelines/store";
import { releaseStages } from "./stages";
import { releaseRequestDigest, ReleaseValidationRefusal } from "./run";
import { mutateReleaseProject, readReleaseProject } from "./store";
import { defaultSeatTickSettings, effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import type { SeatTickSources } from "@/lib/monitor/seatTickSources";
import type { SeatTickCheckInput } from "@/lib/monitor/types";
import type { CreatePipelineRequest } from "@/lib/pipelines/types";
import { releaseState } from "./policy";
import { ready } from "./policy.fixture";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

async function repository(packageDir = "") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-tags-test-"));
  directories.push(root);
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  if (packageDir) fs.mkdirSync(path.join(repo, packageDir));
  const remote = path.join(root, "origin.git");
  const env = { ...process.env, GIT_AUTHOR_NAME: "Release fixture", GIT_AUTHOR_EMAIL: "noreply@example.test",
    GIT_COMMITTER_NAME: "Release fixture", GIT_COMMITTER_EMAIL: "noreply@example.test",
    GIT_AUTHOR_DATE: "2026-10-17T00:00:00Z", GIT_COMMITTER_DATE: "2026-10-17T00:00:00Z" };
  const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: repo, env })).stdout.trim();
  await git("init", "--bare", remote); await git("init", "-b", "main");
  await git("remote", "add", "origin", remote);
  let sequence = 0;
  const commit = async (subject: string) => {
    fs.writeFileSync(path.join(repo, "component.ts"), `export const value = ${sequence++};\n`);
    fs.writeFileSync(path.join(repo, packageDir, "package.json"), JSON.stringify({ name: "release-fixture", version: "1.15.0" }));
    await git("add", "."); await git("commit", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  const cut = await commit("Initial product (#1)");
  // An older release annotated later must not displace the highest version.
  env.GIT_COMMITTER_DATE = "2026-10-22T00:00:00Z";
  await git("tag", "-a", "v1.13.0", "-m", "Release 1.13.0");
  env.GIT_COMMITTER_DATE = "2026-10-19T00:00:00Z";
  await commit("Released feature (#2)"); await git("tag", "v1.14.0");
  env.GIT_COMMITTER_DATE = "2026-10-20T00:00:00Z";
  const released = await commit("Release 1.15.0 (#3)");
  await git("tag", "-a", "v1.15.0", "-m", "Delegatus 1.15.0", "-m", `Release-Cut: ${released}`);
  env.GIT_COMMITTER_DATE = "2026-10-21T00:00:00Z";
  await commit("Next feature (#4)");
  const next = await commit("Next fix (#5)");
  await git("tag", "v2.0.0-rc.1");
  await git("push", "origin", "main", "--tags");
  return { repo, git, cut, released, next };
}

test("a queued request skips every repository read while releases are off, then reports a nested workspace as inapplicable", async () => {
  const h = await repository("web");
  const project = "nested-release-fixture";
  const at = "2026-10-22T23:30:00Z";
  const now = Date.parse(at);
  const actor = { kind: "gateway" as const, project, conversationId: null, seatEpoch: null };
  const release = { enabled: false, askBeforePublish: true, minChanges: 30, minGapHours: 12, updatedAt: at, setBy: actor, why: null };
  const settings = { ...defaultSeatTickSettings(project), release };
  const seat = { conversationId: "conversation_seat", seatEpoch: 1 };
  let repositoryReads = 0;
  const controller = releaseControllerForSources({
    now: () => now, settings: () => settings, seatFor: () => ({ active: seat }),
    registry: () => ({ conversation: () => ({ generations: [{ path: "fixture-seat" }] }) }),
    pipelines: () => { repositoryReads++; return [{ project, repoDir: h.repo, createdAt: at }]; },
  } as unknown as SeatTickSources);
  const input = { project, seat, settings: effectiveSeatTickSettings(settings, now, 60_000) } as SeatTickCheckInput;
  const request = { at: "2026-10-21T00:00:00Z", by: actor, why: "queued release" };
  mutateReleaseProject(project, row => ({ ...row, request }));

  expect(await controller.reconcile(project)).toBeNull();
  expect(await controller.launchIfDue(input)).toBeNull();
  expect(repositoryReads).toBe(0);
  expect(readReleaseProject(project).request).toEqual(request);

  release.enabled = true;
  expect(await controller.launchIfDue(input)).toBe("release: not applicable (origin/main has no root package.json)");
  expect(repositoryReads).toBe(1);
  expect(readReleaseProject(project)).toMatchObject({ request, live: null });
});

test("the newest stable real tag supplies both lastTag and the visible change range", async () => {
  const h = await repository();
  const tag = await latestReleaseTag(h.repo);
  expect(tag).toEqual({ name: "v1.15.0", version: "1.15.0", at: Date.parse("2026-10-20T00:00:00Z"), boundary: h.released });
  const changes = await changesSinceRelease(h.repo, tag.name, h.next);
  expect(changes.map(change => change.subject)).toEqual(["Next fix (#5)", "Next feature (#4)"]);
  const policy = { ...ready(), now: Date.parse("2026-10-22T23:30:00Z"), mainVersion: tag.version,
    lastTag: tag, changes, minChanges: 2, deployments: [{ revision: h.next, at: Date.parse("2026-10-21T00:00:00Z") }] };
  expect(await releaseState(policy)).toMatchObject({ state: "due", count: 2 });
});

test("a squash-integrated release keeps post-cut product PRs in the next changelog", async () => {
  const h = await repository();
  await h.git("tag", "-a", "v1.16.0", h.next, "-m", "Delegatus 1.16.0", "-m", `Release-Cut: ${h.released}`);
  await h.git("push", "origin", "refs/tags/v1.16.0");
  const tag = await latestReleaseTag(h.repo);
  expect(tag).toMatchObject({ name: "v1.16.0", boundary: h.released });
  const changes = await changesSinceRelease(h.repo, tag.name, h.next, undefined, tag.boundary);
  expect(changes.map(change => change.subject)).toEqual(["Next fix (#5)", "Next feature (#4)"]);
});

test("a local-only failed-push version cannot replace the last remote release tag", async () => {
  const h = await repository();
  await h.git("tag", "-a", "v9.9.9", h.next, "-m", "Delegatus 9.9.9");
  const remoteRelease = await latestReleaseTag(h.repo);
  expect(remoteRelease).toMatchObject({ name: "v1.15.0", version: "1.15.0" });
  expect((await changesSinceRelease(h.repo, remoteRelease.name, h.next, undefined, remoteRelease.boundary)).map(change => change.subject))
    .toEqual(["Next fix (#5)", "Next feature (#4)"]);
});

test("a manually pushed and published tag covers an older frozen cut", async () => {
  const h = await repository();
  expect(await supersedingReleaseTag(h.repo, { cut: h.cut, lastTag: "v1.13.0" }, undefined,
    async (name, version, revision) => {
      expect(name).toBe("release-fixture");
      expect(version).toBe("1.15.0");
      expect(revision).toBe(h.released);
      return true;
    })).toBe("v1.15.0");
});

test("review: an unpublished higher tag does not hide a published covering release", async () => {
  const h = await repository();
  await h.git("tag", "v1.16.0", h.next);
  const checked: string[] = [];
  expect(await supersedingReleaseTag(h.repo, { cut: h.cut, lastTag: "v1.13.0" }, undefined,
    async (_name, version) => { checked.push(version); return version === "1.15.0"; })).toBe("v1.15.0");
  expect(checked).toEqual(["1.15.0"]);
});

test("a tag before the cut and an unpublished tag cannot supersede a release", async () => {
  const h = await repository();
  expect(await supersedingReleaseTag(h.repo, { cut: h.next, lastTag: "v1.13.0" }, undefined,
    async () => { throw new Error("a newer cut must not query publication"); })).toBeNull();
  expect(await supersedingReleaseTag(h.repo, { cut: h.cut, lastTag: "v1.13.0" }, undefined, async () => false)).toBeNull();
  expect(await supersedingReleaseTag(h.repo, { cut: h.cut, lastTag: "v1.15.0" }, undefined,
    async () => { throw new Error("the same version must not supersede itself"); })).toBeNull();
});

test("an unrelated cut is retained and unreadable ancestry or publication is reported", async () => {
  const h = await repository();
  await h.git("checkout", "--orphan", "unrelated");
  await h.git("commit", "--allow-empty", "-m", "Unrelated root");
  const unrelated = await h.git("rev-parse", "HEAD");
  expect(await supersedingReleaseTag(h.repo, { cut: unrelated, lastTag: "v1.13.0" }, undefined, async () => true)).toBeNull();
  await expect(supersedingReleaseTag(h.repo, { cut: "missing-revision", lastTag: "v1.13.0" }, undefined, async () => true)).rejects.toThrow();
  await expect(supersedingReleaseTag(h.repo, { cut: h.cut, lastTag: "v1.13.0" }, undefined,
    async () => { throw new Error("registry unavailable"); })).rejects.toThrow("registry unavailable");
});

test.each(["fetch", "tags", "empty"])("%s tag evidence is never treated as a superseding release", async failure => {
  await expect(latestReleaseTag("repo", async (_file, args) => {
    if (args[0] === "fetch") { if (failure === "fetch") throw new Error("fetch unreadable"); return ""; }
    if (args[0] === "ls-remote") { if (failure === "tags") throw new Error("tags unreadable"); return ""; }
    return "";
  })).rejects.toThrow(failure === "empty" ? "existing version tag" : `${failure} unreadable`);
});

test("the production adapter settles the actual stored done task without repository observation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-task-test-")); directories.push(root);
  for (const name of ["home", "config", "tmp", "state"]) fs.mkdirSync(path.join(root, name));
  const script = `
    const { createTask } = await import(${JSON.stringify(new URL("../tasks/commands.ts", import.meta.url).href)});
    const { mutateTasksFile } = await import(${JSON.stringify(new URL("../tasks/store.ts", import.meta.url).href)});
    const { mutateReleaseProject } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const { releaseStatus } = await import(${JSON.stringify(new URL("./answer.ts", import.meta.url).href)});
    const { releaseControllerForSources } = await import(${JSON.stringify(new URL("./production.ts", import.meta.url).href)});
    const project = "release-adapter";
    const at = "2026-10-19T00:00:00Z";
    mutateTasksFile(state => {
      const result = createTask(state.tasks, { project, text: "Finished release", placement: "unplaced" }, state.recentCreates,
        { id: () => "finished-release-task", now: () => at });
      if (!result.ok) throw new Error(result.error);
      return { state: { tasks: result.tasks.map(task => ({ ...task, status: "done" })), recentCreates: result.recentCreates }, result: null };
    });
    mutateReleaseProject(project, row => ({ ...row, live: { key: "stale-release", cut: "old-cut", lastTag: "v1.13.0",
      trigger: "requested", startedAt: Date.parse(at), taskId: "finished-release-task", pipelineId: null, request: null } }));
    const controller = releaseControllerForSources({ now: () => Date.parse("2026-10-22T23:30:00Z"),
      tasks: () => { throw new Error("a keyed read must not load the task list"); } });
    await controller.reconcile(project);
    console.log(JSON.stringify(releaseStatus(project)));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], { timeout: 15_000,
    env: { ...process.env, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"),
      TMPDIR: path.join(root, "tmp"), LLV_STATE_DIR: path.join(root, "state") } });
  expect(JSON.parse(stdout)).toMatchObject({ live: null, lastRun: { outcome: "completed", reason: "task-done" } });
});


test("the production release task producer remains undated", async () => {
  const runModule = await import("./run");
  const { loadTasks } = await import("@/lib/tasks/store");
  const original = runModule.productionReleaseController;
  let taskId: string | undefined;
  const intercepted = spyOn(runModule, "productionReleaseController").mockImplementation(ports => {
    taskId = ports.task("release-due-policy", {
      key: "release-due-policy", request: { task: "Release fixture", spec: "A system-owned release" },
    } as Parameters<typeof ports.task>[1]);
    return original(ports);
  });
  try {
    releaseControllerForSources({ now: () => Date.parse("2026-10-23T10:00:00Z") } as Parameters<typeof releaseControllerForSources>[0]);
    expect(taskId).toBeDefined();
    const task = loadTasks().find(task => task.id === taskId);
    expect(task?.text).toBe("Release fixture");
    expect(task?.dueAt).toBeUndefined(); expect(task?.dueTz).toBeUndefined();
  } finally { intercepted.mockRestore(); }
});

test("the real create validator proves an oversized refusal; admitted receipts and ambiguous errors keep their identity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-create-test-")); directories.push(root);
  const previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  try {
    const cut = "a".repeat(40);
    const ports = { roleLookup: pipelineRoleLookup, projectForCwd: () => "release-create", sourcePathAllowed: () => true,
      conversationIdForPath: () => "creator", now: () => "2026-10-26T12:00:00Z",
      preflightRepo: async () => ({ ok: true, repoDir: root, gitCommonDir: path.join(root, ".git"), worktreeParent: root }),
      exec: async (_file: string, args: string[]) => {
        if (args.length === 1 && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
        if (args[0] === "-c" && args[2] === "remote" && args[3] === "-v") {
          const probe = /^remote\.([^=]+)\.url=(.*)$/.exec(args[1]!);
          if (probe) return { code: 0, stdout: `${probe[1]}\t${probe[2]} (fetch)\n${probe[1]}\t${probe[2]} (push)\n`, stderr: "" };
        }
        return { code: 0, stdout: args[0] === "rev-parse" ? cut : path.join(root, "remote.git"), stderr: "" };
      },
    } as unknown as PipelinePorts;
    const create: typeof createPipelineFromRequest = (request, _ports, options) => createPipelineFromRequest(request, ports, options);
    const request: CreatePipelineRequest = { task: "Release fixture", repoDir: root, src: "fixture", baseRef: cut, autoStart: true,
      stages: releaseStages({ cut, lastTag: "v1.16.0", changes: [], askBeforePublish: true }) };
    const oversized = structuredClone(request);
    oversized.stages[0].prompt = "x".repeat(16_350);
    let refusal: unknown;
    try { await createReleasePipeline(oversized, "refused-key", create); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(ReleaseValidationRefusal);
    expect((refusal as ReleaseValidationRefusal).digest).toBe(releaseRequestDigest(oversized));
    expect(pipelineDeliveryLookup({ requestKey: "refused-key" })).toBeNull();
    const empty = structuredClone(request); empty.stages[0].prompt = "";
    let emptyRefusal: unknown;
    try { await createReleasePipeline(empty, "empty-key", create); } catch (error) { emptyRefusal = error; }
    expect(emptyRefusal).toBeInstanceOf(Error);
    expect(emptyRefusal).not.toBeInstanceOf(ReleaseValidationRefusal);
    const id = await createReleasePipeline(request, "accepted-key", create);
    expect(await createReleasePipeline(request, "accepted-key", create)).toBe(id);
    expect(pipelineDeliveryLookup({ requestKey: "accepted-key" })?.creationRequest?.digest).toBe(releaseRequestDigest(request));
    expect(loadPipelines()).toHaveLength(1);
    // Changing an admitted key's payload is an idempotency conflict, even if
    // the replacement also has an oversized prompt.
    let conflict: unknown;
    try { await createReleasePipeline(oversized, "accepted-key", create); } catch (error) { conflict = error; }
    expect(conflict).toBeInstanceOf(Error);
    expect(conflict).not.toBeInstanceOf(ReleaseValidationRefusal);
    expect(loadPipelines()).toHaveLength(1);
    for (const result of [
      { status: 400, error: "stage prepare prompt exceeds 8000 characters" },
      { status: 503, error: "unavailable", violations: [{ field: "stages[0].prompt", message: "unavailable", expected: "available" }] },
    ]) {
      let error: unknown;
      try { await createReleasePipeline(oversized, "ambiguous-key", async () => result); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ReleaseValidationRefusal);
    }
    await expect(createReleasePipeline(oversized, "transport-key", async () => { throw new Error("lost reply"); })).rejects.toThrow("lost reply");
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  }
});
