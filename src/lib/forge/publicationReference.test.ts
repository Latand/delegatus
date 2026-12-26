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

test("a form or report that names another pull request shows it without its lane's revision", () => {
  const { lane, round, task, store, report } = orchard({ 27: "open", 31: "open" });
  round.source = { conversationId: null };
  store();
  const about = (title: string) => formPublicationReference({ ...round, title }, task);
  const other = { pipelineId: lane.id, pr: { number: 31 }, revision: null };
  expect(about("Merge PR #31 first?")).toMatchObject(other);
  expect(reportPublicationReference(report({ body: `${lane.id} waits for PR 31. Keep the labels?` }))).toMatchObject(other);
  const own = { pipelineId: lane.id, pr: { number: 27 }, revision: publicationHead };
  expect(about("Merge PR #27 first?")).toMatchObject(own);
  expect(reportPublicationReference(report({ body: `${lane.id} waits for PR 27. Keep the labels?` }))).toMatchObject(own);
  // A pull request linked by hand is not the one the lane delivers.
  lane.workLinks = [link(31)];
  store();
  expect(about("Merge PR #31 first?")).toMatchObject(other);
});

test("a lane without a pull request lends its revision to none", () => {
  const { lane, round, task, store, report } = orchard({ 31: "open" });
  delete lane.delivery;
  task.workLinks = [];
  store();
  expect(formPublicationReference({ ...round, title: "Merge PR #31 first?" }, task)).toMatchObject({ pr: { number: 31 }, revision: null });
  expect(reportPublicationReference(report({ body: `${lane.id} waits for PR 31. Keep the labels?` }))).toMatchObject({ pr: { number: 31 }, revision: null });
  // On its own page the form still names what its lane checked.
  expect(formPublicationReference(round, task)).toMatchObject({ pr: null, link: prototypeTelegramLink(round), revision: publicationHead });
});

test("a pull request address counts only in this project's repository", () => {
  const { round, task, store, report } = orchard({ 27: "open", 31: "open" });
  round.source = { conversationId: null };
  store();
  const linked = (href: string) => formPublicationReference({ ...round, questions: [{ id: "fix", text: "Take the fix?",
    options: [{ id: "yes", label: "Yes", recommended: true }, { id: "no", label: "No" }], links: [{ label: "Fix", href }] }] }, task).pr?.number;
  for (const foreign of ["https://github.com/elsewhere/library/pull/31", "https://github.com/example/orchard-fork/pull/31",
    "https://code.example/example/orchard/pull/31", "https://code.example/github.com/example/orchard/pull/31",
    "https://github.com/elsewhere/library/issues/5/#31"]) {
    expect([foreign, linked(foreign)]).toEqual([foreign, 27]);
    expect(reportPublicationReference(report({ body: `Take ${foreign}?` })).pr).toBeNull();
  }
  for (const own of ["https://github.com/example/orchard/pull/31", "https://www.github.com/Example/Orchard/pull/31/files#diff-1"])
    expect([own, linked(own)]).toEqual([own, 31]);
  const named = (body: string) => reportPublicationReference(report({ body })).pr?.number;
  expect(named("Merge github.com/example/orchard/pull/31, please?")).toBe(31);
  expect(named("Take https://github.com/elsewhere/library/pull/27 into #31?")).toBe(31);
  // Two of this project's pull requests stay a choice, so neither is named.
  expect(named("[a](https://github.com/example/orchard/pull/27)[b](https://github.com/example/orchard/pull/31)?")).toBeUndefined();
});

test("an address under the repository's former name still names its pull request", () => {
  const { store, report } = orchard({ 31: "open" });
  store();
  updateForgeCache(data => { data.repositories["example/grove"] = { ...emptyRepositoryEntry(), canonical: "example/orchard" }; });
  expect(reportPublicationReference(report({ body: "Merge https://github.com/example/grove/pull/31?" }))).toMatchObject({ pr: { number: 31 } });
});
