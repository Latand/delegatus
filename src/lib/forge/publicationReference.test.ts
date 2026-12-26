import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { publicationHead, publicationPr, publicationTask } from "@/lib/externalRelay/ownerPublications.fixture";
import { savePipelines } from "@/lib/pipelines/store";
import { recordProjectRemote, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { prototypeTelegramLink, taskTelegramLink } from "@/lib/prototypeReview/telegramLink";
import { saveTasks } from "@/lib/tasks/store";
import type { StoredWorkLink } from "@/lib/forge/workLinks";
import { emptyRepositoryEntry, resetForgeCacheForTests, updateForgeCache, type StoredPullRequest } from "./cache";
import { formPublicationReference, reportPublicationReference, revisionUrl, type ReportSubject } from "./publicationReference";

let root: string;
let before: string | undefined;
beforeEach(() => {
  before = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "publication-reference-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  resetProjectAliasesForTests();
  resetForgeCacheForTests();
});
afterEach(() => {
  if (before === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = before;
  resetProjectAliasesForTests();
  resetForgeCacheForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

const at = "2026-10-11T12:00:00Z";
const link = (number: number): StoredWorkLink => ({ repository: "example/orchard", number, kind: "pr", addedAt: at, addedBy: "operator" });
const pullRequest = (number: number, state: StoredPullRequest["state"]): StoredPullRequest => ({ url: `https://github.com/example/orchard/pull/${number}`,
  headRefName: `feature/${number}`, createdAt: at, state, closes: [], checkedAt: at });

/** One reviewed lane on one task, in a project whose repository is recorded. */
function orchard(prs: Record<number, StoredPullRequest["state"]> = {}) {
  const identity = projectIdentityFromRemote("https://github.com/example/orchard", root)!;
  recordProjectRemote(identity);
  updateForgeCache(data => { data.repositories["example/orchard"] = { ...emptyRepositoryEntry(), completeSince: at,
    prs: Object.fromEntries(Object.entries(prs).map(([number, state]) => [number, pullRequest(Number(number), state)])) }; });
  const { lane, round, task } = publicationTask();
  lane.project = round.project = task.project = identity.project;
  const store = () => { saveTasks([task]); savePipelines([lane]); };
  const report = (extra: Partial<ReportSubject> = {}): ReportSubject => ({ project: identity.project, class: "question", body: "Keep the labels?", ...extra });
  return { lane, round, task, store, report };
}

test("a form names its lane's pull request and the revision that lane's review judged", () => {
  const { lane, round, task, store } = orchard();
  store();
  const reference = formPublicationReference(round, task);
  expect(reference).toEqual({ taskId: task.id, pipelineId: lane.id, pr: publicationPr, link: null, revision: publicationHead });
  expect(revisionUrl(reference)).toBe(`${publicationPr.url}/commits/${publicationHead}`);
});

test("a form without a pull request links its review page and claims no revision", () => {
  const { round, task } = orchard();
  task.workLinks = [];
  round.source = { conversationId: null };
  saveTasks([task]);
  expect(formPublicationReference(round, task)).toEqual({ taskId: task.id, pipelineId: null, pr: null,
    link: prototypeTelegramLink(round), revision: null });
});

test("a stage that judges nothing contributes no revision", () => {
  const { lane, round, task, store } = orchard();
  lane.stages[0]!.role = { roleId: "builder" };
  lane.stages[0]!.effectiveRole.roleId = "builder";
  lane.runs[0]!.attempts[0]!.effectiveRole.roleId = "builder";
  store();
  expect(formPublicationReference(round, task)).toMatchObject({ pr: publicationPr, revision: null });
});

test("a report finds its subject by the task, lane or pull request it names", () => {
  const { lane, task, store, report } = orchard({ 27: "open", 31: "open" });
  store();
  const resolved = { taskId: task.id, pipelineId: lane.id, pr: { ...publicationPr, state: "open" as const }, link: null, revision: publicationHead };
  expect(reportPublicationReference(report({ body: `Keep the labels of ${lane.id}?` }))).toEqual(resolved);
  expect(reportPublicationReference(report({ key: `finished:${task.id}` }))).toEqual(resolved);
  expect(reportPublicationReference(report({ body: "Merge PR 31?" }))).toMatchObject({ taskId: null, pr: { number: 31 } });
  // A status report asks nothing about the revision.
  expect(reportPublicationReference(report({ class: "status", body: lane.id }))).toMatchObject({ pr: { number: 27 }, revision: null });
  expect(reportPublicationReference(report({ project: "project-elsewhere", body: `${lane.id} ${task.id}` })))
    .toEqual({ taskId: null, pipelineId: null, pr: null, link: null, revision: null });
});

test("of several pull requests only a single open one is named; otherwise the task page is", () => {
  const { task, report } = orchard({ 27: "merged", 28: "open", 29: "open" });
  task.workLinks = [link(27), link(28)];
  saveTasks([task]);
  const subject = report({ key: `finished:${task.id}` });
  expect(reportPublicationReference(subject)).toMatchObject({ pr: { number: 28 }, link: null });
  task.workLinks = [link(27), link(28), link(29)];
  saveTasks([task]);
  expect(reportPublicationReference(subject)).toMatchObject({ pr: null, link: taskTelegramLink(task.id) });
  expect(reportPublicationReference({ ...subject, body: "PR 28 or PR 29?" })).toMatchObject({ pr: null });
});
