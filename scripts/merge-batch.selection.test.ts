import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupBatchFixtures, landingFixture, review } from "./merge-batch.fixture";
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

test("approval on the current head, explicit review precedence, veto, dismissals and held work", async () => {
  const f = landingFixture();
  for (let n = 1; n <= 10; n++) f.addPr(n, n + ".txt", "data");
  const { pulls } = f.evidence();
  pulls[1]!.owner!.review!.reviewHeadSha = "0".repeat(40);
  pulls[2]!.held = true;
  f.views.get(3)!.isDraft = true;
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
