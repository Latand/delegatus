import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupBatchFixtures, landingFixture, restartBatch, review } from "./merge-batch.fixture";
import { git } from "./merge-batch";

afterEach(cleanupBatchFixtures);

test("all unordered main-clean pairs, with ascending greedy picks over a shuffled path", async () => {
  const f = landingFixture();
  const c = f.addPr(14, "story.txt", "first\nsecond\nthird\nfourth\nC\n");
  f.addPr(13, "story.txt", "B\nsecond\nthird\nfourth\nB\n");
  const a = f.addPr(12, "story.txt", "A\nsecond\nthird\nfourth\nfifth\n");
  const d = f.addPr(15, "other.txt", "new");
  f.seed("other.txt", "main");
  f.evidence();
  const receipt = await f.batch.select();
  expect(receipt.main).toBe(git(f.repo, ["rev-parse", "HEAD"]));
  // #15 conflicts with main, so it has no main-relative result to pair.
  expect(receipt.pairs).toBe(3);
  expect(receipt.conflicts).toEqual([[12, 13], [13, 14]]);
  expect(receipt.chosen).toEqual([{ number: 12, reviewed: a }, { number: 14, reviewed: c }]);
  expect(receipt.integration).toMatchObject([{ number: 15, head: d, lane: "lane-15", action: "integration" }]);
  expect(receipt.excluded).toEqual([{ number: 13, reason: "conflicts with #12" }, { number: 15, reason: "main conflict" }]);
  await expect(f.batch.build("12@" + a)).rejects.toThrow("build --selected");
  const built = await f.batch.build("--selected");
  expect(built.rows.map(row => row.number)).toEqual([12, 14]);
  expect(built.handoffs).toEqual(receipt.integration);
});

test("pairs merge main-clean results against the pinned main, so a branch from before a main revert stays compatible", async () => {
  const f = landingFixture();
  const original = "first\nsecond\nthird\nfourth\nfifth\n";
  const a = f.addPr(12, "story.txt", original.replace("first", "A"));
  f.seed("story.txt", original.replace("first", "B"));
  const b = f.addPr(13, "other.txt", "new");
  f.seed("story.txt", original);
  f.evidence();
  // The raw heads disagree on the line main changed and then reverted.
  expect(() => git(f.repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", a, b])).toThrow();
  const receipt = await f.batch.select();
  expect(receipt.pairs).toBe(1);
  expect(receipt.conflicts).toEqual([]);
  expect(receipt.chosen).toEqual([{ number: 12, reviewed: a }, { number: 13, reviewed: b }]);
  expect(receipt.excluded).toEqual([]);
  const built = await f.batch.build("--selected");
  expect(built.rows.map(row => [row.number, row.status])).toEqual([[12, "clean"], [13, "clean"]]);
  expect(git(built.work, ["show", `${built.tip}:story.txt`])).toBe(original.replace("first", "A").trimEnd());
});

test("explicit owner and predecessor holds exclude drafts and ready PRs until release", async () => {
  const f = landingFixture();
  for (const n of [1, 2, 3]) f.addPr(n, n + ".txt", "data");
  const { pulls } = f.evidence();
  f.views.get(1)!.isDraft = true;
  pulls[1]!.owner!.mergeHeldBy = "creator";
  pulls[2]!.mergeHeldBy = "project seat";
  f.saveLanes();
  expect((await f.batch.select()).chosen.map(row => row.number)).toEqual([3]);
  expect(f.calls.some(args => args[1] === "ready")).toBeFalse();
  delete pulls[1]!.owner!.mergeHeldBy;
  pulls[2]!.mergeHeldBy = null;
  f.saveLanes();
  expect((await f.batch.select()).chosen.map(row => row.number)).toEqual([1, 2, 3]);
  expect(f.calls.filter(args => args[1] === "ready")).toHaveLength(1);
  pulls[1]!.mergeHeldBy = "operator";
  f.saveLanes();
  await expect(f.batch.build("--selected")).rejects.toThrow("reselect");
  pulls[1]!.mergeHeldBy = null;
  f.saveLanes();
  expect((await f.batch.build("--selected")).rows.map(row => row.status)).toEqual(["clean", "clean", "clean"]);
});

test("explicit pairs respect a hold in the supplied lane snapshot", async () => {
  const f = landingFixture();
  const head = f.addPr(1, "one.txt", "data");
  f.evidence().pulls[1]!.mergeHeldBy = "operator";
  f.saveLanes();
  await expect(f.batch.build(`1@${head}`)).rejects.toThrow("Eligibility changed");
});

test("a snapshot missing the explicit hold lookup cannot authorize readiness", async () => {
  const f = landingFixture();
  f.addPr(1, "one.txt", "data");
  f.views.get(1)!.isDraft = true;
  Reflect.deleteProperty(f.evidence().pulls[1]!, "mergeHeldBy");
  f.saveLanes();
  await expect(f.batch.select()).rejects.toThrow("Missing merge hold lookup");
  expect(f.calls.some(args => args[1] === "ready")).toBeFalse();
});

test("approval on the current head, explicit review precedence, veto, dismissals and held work", async () => {
  const f = landingFixture();
  for (let n = 1; n <= 10; n++) f.addPr(n, n + ".txt", "data");
  const { pulls } = f.evidence();
  pulls[1]!.owner!.review!.reviewHeadSha = "0".repeat(40);
  pulls[2]!.held = true;
  f.views.get(3)!.isDraft = true;
  delete pulls[3]!.owner!.review;
  f.views.get(4)!.headRefName = "merge-batch/test";
  f.votes.set(5, [review("one", "CHANGES_REQUESTED"), review("one", "COMMENTED")].join("\n"));
  for (const n of [6, 7, 8, 9]) {
    pulls[n]!.owner = null;
    const vote = JSON.stringify({ reviewer: "one", state: "APPROVED", isBot: n === 7,
      commit_id: n === 8 ? f.base : f.views.get(n)!.headRefOid });
    f.votes.set(n, [review("one", "CHANGES_REQUESTED"), vote, review("one", n === 9 ? "DISMISSED" : "COMMENTED")].join("\n"));
  }
  f.saveLanes();
  const selected = await f.batch.select();
  expect(selected.candidates.map(pr => [pr.number, pr.source])).toEqual([[6, "approval"], [10, "lane"]]);
  expect(selected.excluded.map(pr => pr.number)).toEqual([1, 2, 3, 4, 5, 7, 8, 9]);
  f.votes.set(6, "");
  await expect(f.batch.build("--selected")).rejects.toThrow("reselect");
  expect((await f.batch.select("10@" + f.views.get(10)!.headRefOid)).chosen).toHaveLength(1);
  expect((await f.batch.select("6@" + f.base)).chosen).toHaveLength(0);
});

test("completed producer without a review stage and last budget fix qualify, an intermediate fix stays draft", async () => {
  const f = landingFixture();
  const built = f.addPr(1, "built.txt", "built");
  const fixed = f.addPr(2, "fixed.txt", "fixed");
  const interim = f.addPr(3, "interim.txt", "interim");
  const { pulls } = f.evidence();
  for (const [index, head] of [built, fixed, interim].entries()) {
    const number = index + 1;
    const lane = pulls[number]!.owner!;
    lane.state = "completed";
    lane.lastPassedCommit = head;
    lane.producer = { stageId: "build", state: "passed", verdict: "pass", provenance: head };
    lane.review = null;
    f.views.get(number)!.isDraft = true;
    if (number === 1) continue;
    const budgetSpent = number === 2;
    lane.review = { stageId: "review", n: 2, state: "failed", verdict: "fail", budgetSpent, fixStageId: "build" };
    lane.producer.activatedBy = { stageId: "review", attempt: 2, edge: "fail", budgetSpent };
  }
  f.saveLanes();
  const selection = await f.batch.select();
  expect(selection.chosen).toEqual([{ number: 1, reviewed: built }, { number: 2, reviewed: fixed }]);
  expect(selection.excluded.map(row => row.number)).toEqual([3]);
  expect(f.views.get(3)!.isDraft).toBeTrue();
  f.views.get(2)!.isDraft = true;
  await expect(restartBatch(f).build("--selected")).rejects.toThrow("Draft status changed");
  expect(f.views.get(2)!.isDraft).toBeTrue();
  f.views.get(2)!.isDraft = false;
  const state = await restartBatch(f).build("--selected");
  expect(state.rows.map(row => row.view.isDraft)).toEqual([false, false]);
  expect(f.calls.filter(args => args[1] === "ready").map(args => args[2])).toEqual(["1", "2"]);
});

test("incomplete or stale producer evidence and unrelated fixes cannot stand in for the final fix", async () => {
  const f = landingFixture();
  const head = f.addPr(1, "work.txt", "work");
  const lane = f.evidence().pulls[1]!.owner!;
  lane.state = "completed";
  lane.lastPassedCommit = head;
  lane.review = null;
  const producer = { stageId: "build", state: "passed", verdict: "pass", provenance: head };
  const excluded = async () => {
    f.saveLanes();
    expect((await f.batch.select()).candidates).toEqual([]);
  };
  await excluded();
  lane.producer = { ...producer, state: "failed" };
  await excluded();
  lane.producer = { ...producer, provenance: f.base };
  await excluded();
  lane.producer = producer;
  lane.state = "running";
  await excluded();
  lane.state = "completed";
  lane.lastPassedCommit = f.base;
  await excluded();
  lane.lastPassedCommit = head;
  delete lane.review;
  await excluded();
  lane.review = { stageId: "review", n: 2, state: "failed", verdict: "fail", budgetSpent: true, fixStageId: "build" };
  await excluded();
  const activation = { stageId: "review", attempt: 2, edge: "fail", budgetSpent: true };
  for (const change of [{ attempt: 1 }, { stageId: "other" }, { edge: "pass" }, { budgetSpent: false }]) {
    lane.producer = { ...producer, activatedBy: { ...activation, ...change } };
    await excluded();
  }
  lane.producer = { ...producer, activatedBy: activation, stageId: "other" };
  await excluded();
  lane.producer = { ...producer, activatedBy: activation, verdict: "fail" };
  await excluded();
  lane.producer = { ...producer, activatedBy: activation, provenance: f.base };
  await excluded();
});

test("required checks apply to approvals and lanes by head and App, including receipt replay", async () => {
  const f = landingFixture();
  const head = f.addPr(1, "approved.txt", "approved");
  const other = f.addPr(2, "lane.txt", "lane");
  f.evidence().pulls[1]!.owner = null;
  f.saveLanes();
  f.votes.set(1, JSON.stringify({ reviewer: "one", state: "APPROVED", isBot: false, commit_id: head }));
  f.views.get(1)!.isDraft = true;
  const batch = restartBatch(f, async args => args[1]?.endsWith("/protection")
    ? JSON.stringify({ required_status_checks: { strict: true, contexts: ["privacy"], checks: [{ context: "privacy", app_id: 17 }] } })
    : f.batch.gh(args));
  const green = { name: "privacy", status: "COMPLETED", conclusion: "SUCCESS", app: { databaseId: 17 } };
  f.views.get(1)!.statusCheckRollup = [{ ...green, conclusion: "FAILURE" }];
  f.views.get(2)!.statusCheckRollup = [{ ...green, app: { databaseId: 18 } }];
  expect((await batch.select()).excluded.map(row => row.reason)).toEqual(["required checks red", "required checks pending"]);
  expect(f.calls.some(args => args[1] === "ready")).toBeFalse();
  f.views.get(1)!.statusCheckRollup = [];
  f.views.get(2)!.statusCheckRollup = [green, { ...green, name: "optional", conclusion: "FAILURE" }];
  expect((await batch.select()).chosen).toEqual([{ number: 2, reviewed: other }]);
  expect(f.calls.some(args => args[1]?.includes("/" + other + "/check-runs"))).toBeTrue();
  f.views.get(2)!.statusCheckRollup = [{ ...green, status: "IN_PROGRESS" }];
  await expect(batch.build("--selected")).rejects.toThrow("Selection changed");
});

test("draft readiness rechecks the head before and after the write and refuses a missing acknowledgement", async () => {
  const f = landingFixture();
  const head = f.addPr(1, "file.txt", "file");
  const pull = f.evidence().pulls[1]!;
  const view = f.views.get(1)!;
  for (const change of ["before", "after", "still draft", "held"]) {
    pull.held = false;
    f.saveLanes();
    view.headRefOid = head;
    view.isDraft = true;
    let reads = 0, writes = 0;
    const batch = restartBatch(f, async args => {
      if (args[1] === "view" && ++reads === 2) {
        if (change === "before") view.headRefOid = f.base;
        if (change === "held") { pull.held = true; f.saveLanes(); }
      }
      if (args[1] === "ready") {
        writes++;
        if (change === "still draft") return "";
        view.headRefOid = f.base;
      }
      return f.batch.gh(args);
    });
    await expect(batch.select()).rejects.toThrow("reselect");
    expect(writes).toBe(change === "before" || change === "held" ? 0 : 1);
    expect(existsSync(batch.stateFile + ".selection")).toBeFalse();
  }
});

test("an empty selection still requires a matching integration lane receipt", async () => {
  const f = landingFixture();
  const head = f.addPr(1, "same.txt", "topic");
  f.seed("same.txt", "main");
  f.evidence();
  const result = await f.batch.select();
  expect(result.chosen).toEqual([]);
  expect(result.integration).toHaveLength(1);
  const proof = { number: 1, head, action: "integration", laneId: "successor" };
  const save = (sha: string) => writeFileSync(join(f.root, "merge-batch-handoffs.json"), JSON.stringify([{ ...proof, head: sha }]));
  save(f.base);
  expect(() => f.batch.verifyHandoffs(result.integration)).toThrow("Missing integration");
  save(head);
  expect(f.batch.verifyHandoffs(result.integration)).toEqual([proof]);
  await expect(f.batch.build("--selected")).rejects.toThrow("Empty selection");
});

test("unreadable reviews, wrong owner, missing evidence, ref drift and Git errors stop discovery", async () => {
  const f = landingFixture();
  f.addPr(1, "first.txt", "data");
  const { pulls } = f.evidence();
  f.votes.set(1, "broken");
  await expect(f.batch.select()).rejects.toThrow("Unreadable review");
  f.votes.clear();
  pulls[1]!.owner!.ownerId = "other";
  f.saveLanes();
  await expect(f.batch.select()).rejects.toThrow("owner");
  delete pulls[1];
  f.saveLanes();
  await expect(f.batch.select()).rejects.toThrow("Missing lane");
  f.evidence();
  f.views.get(1)!.headRefOid = f.base;
  f.evidence();
  await expect(f.batch.select()).rejects.toThrow("Fetched head moved");
  git(f.repo, ["remote", "remove", "origin"]);
  await expect(f.batch.select()).rejects.toThrow();
});
