import { expect, test } from "bun:test";
import { writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readWorktreeProvenance } from "../src/lib/pipelines/worktreeProvenance";
import { git, patchId, MergeBatch } from "./merge-batch";
import { fixture, successfulCommand, installMergeBatchFixtures } from "./merge-batch.fixture";

installMergeBatchFixtures();

test("gh 2.45 builds a batch with the same closing lines despite its unsupported JSON field", async () => {
  const f = fixture();
  const head = f.addPr(12, "a.txt", "healthy");
  f.views.get(12)!.closingIssuesReferences = [{ repository: "example/fixture", number: 112 }, { repository: "example/fixture", number: 113 }];
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view" && args[args.indexOf("--json") + 1]?.split(",").includes("closingIssuesReferences")) {
      throw new Error('Unknown JSON field: "closingIssuesReferences"\nAvailable fields:\n  baseRefName\n  body\n  headRefOid\n  number');
    }
    if (args[0] === "api" && args[1] === "graphql") return "example/fixture#112\nexample/fixture#113";
    return f.gh(args);
  };
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), f.good, gh);
  const state = await batch.build(`12@${head}`);
  expect(state.rows.map(row => row.status)).toEqual(["clean"]);
  expect(state.rows[0]!.view.closingIssuesReferences).toEqual([{ repository: "example/fixture", number: 112 }, { repository: "example/fixture", number: 113 }]);
  expect(batch["body"](state, "example/fixture").split("\n").filter(line => line.startsWith("Closes "))).toEqual(["Closes #112", "Closes #113"]);
  expect(calls.some(args => args[0] === "api" && args[1] === "graphql" && args.includes("--paginate"))).toBeTrue();
});

test.each(["old metadata", "unknown version"])("gh without a required capability refuses before worktree or bootstrap: %s", async fault => {
  const f = fixture();
  const head = f.addPr(12, "a.txt", "healthy");
  const before = git(f.repo, ["worktree", "list", "--porcelain"]);
  const files = readdirSync(f.root).sort();
  const commands: string[][] = [], calls: string[][] = [];
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), async (_cwd, args) => {
    commands.push(args); return successfulCommand(args);
  }, async args => {
    calls.push(args);
    if (args[0] === "--version") {
      if (fault === "old metadata") return "gh version 2.17.0 (fixture)";
      if (fault === "unknown version") throw new Error("version unavailable");
      return f.gh(args);
    }
    return f.gh(args);
  });
  await expect(batch.build(`12@${head}`)).rejects.toThrow("Missing gh capability: pr view --json headRefOid (requires gh >= 2.18.0)");
  expect(calls).toEqual([["--version"]]);
  expect(commands).toEqual([]);
  expect(git(f.repo, ["worktree", "list", "--porcelain"])).toBe(before);
  expect(readdirSync(f.root).sort()).toEqual(files);
});

test.each(["2.18.0", "3.0.0"])("gh %s can build at the metadata floor or a later major", async version => {
  const f = fixture();
  const head = f.addPr(12, "a.txt", "healthy");
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), f.good, async args =>
    args[0] === "--version" ? `gh version ${version} (fixture)` : f.gh(args));
  const state = await batch.build(`12@${head}`);
  expect(state.rows.map(row => row.status)).toEqual(["clean"]);
  expect(batch["body"](state, "example/fixture")).toContain("Closes #112");
});

test.each([0, 101])("GraphQL closing references preserve all %i issues in the batch body", async count => {
  const f = fixture();
  const head = f.addPr(12, "a.txt", "healthy");
  const references = Array.from({ length: count }, (_, index) => ({ repository: "example/fixture", number: index + 100 }));
  f.views.get(12)!.closingIssuesReferences = references;
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), f.good, async args => {
    if (args[0] === "api" && args[1] === "graphql") {
      expect(args).toContain("--paginate");
      expect(args).toContain("owner={owner}");
      expect(args).toContain("name={repo}");
      expect(args).toContain("number=12");
      expect(args[args.indexOf("--jq") + 1]).toBe('.data.repository.pullRequest.closingIssuesReferences.nodes[] | .repository.nameWithOwner + "#" + (.number | tostring)');
      expect(args.find(arg => arg.startsWith("query="))).toContain("nodes { number repository { nameWithOwner } }");
    }
    return f.gh(args);
  });
  const state = await batch.build(`12@${head}`);
  expect(state.rows[0]!.view.closingIssuesReferences).toEqual(references);
  expect(batch["body"](state, "example/fixture").split("\n").filter(line => line.startsWith("Closes ")))
    .toEqual(references.map(issue => `Closes #${issue.number}`));
});

test.each([
  { name: "a foreign-only reference", carried: [["other/widgets#42"]], closes: ["Closes other/widgets#42"] },
  { name: "equal numbers in two repositories", carried: [["other/widgets#42"], ["example/fixture#42"]], closes: ["Closes other/widgets#42", "Closes #42"] },
  { name: "one issue named by two members", carried: [["other/widgets#42", "example/fixture#7"], ["Other/Widgets#42", "Example/Fixture#7"]], closes: ["Closes other/widgets#42", "Closes #7"] },
])("the batch closes each issue in its own repository: $name", async ({ carried, closes }) => {
  const f = fixture();
  const heads = carried.map((references, index) => {
    const number = 12 + index, head = f.addPr(number, `${number}.txt`, "healthy");
    f.views.get(number)!.closingIssuesReferences = references.map(reference => {
      const [repository, issue] = reference.split("#");
      return { repository, number: Number(issue) };
    });
    return `${number}@${head}`;
  });
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), f.good, f.gh);
  await batch.build(heads.join(","));
  // The saved state is what a restarted run writes the body from.
  expect(batch["body"](batch.read(), "example/fixture").split("\n").filter(line => line.startsWith("Closes "))).toEqual([...closes]);
});

test.each(["refused", "invalid"])("an unreadable closing reference response refuses batch construction: %s", async fault => {
  const f = fixture();
  const head = f.addPr(12, "a.txt", "healthy");
  const commands: string[][] = [];
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), async (_cwd, args) => {
    commands.push(args); return successfulCommand(args);
  }, async args => {
    if (args[0] === "api" && args[1] === "graphql") {
      if (fault === "refused") throw new Error("GraphQL read refused");
      return "example/fixture#112\ninvalid";
    }
    return f.gh(args);
  });
  await expect(batch.build(`12@${head}`)).rejects.toThrow(fault === "refused" ? "GraphQL read refused" : "Invalid closing issue response");
  expect(commands).toEqual([]);
});

test("real squash accepts context drift, preserves reviewed patch and defers every conflict", async () => {
  const f = fixture();
  const clean = f.addPr(12, "story.txt", "first\nsecond changed\nthird\nfourth\nfifth\n");
  const conflict = f.addPr(13, "story.txt", "first\nsecond alternative\nthird\nfourth\nfifth\n");
  writeFileSync(join(f.repo, "story.txt"), "first\nsecond\nthird\nnew fourth\nfifth\n");
  git(f.repo, ["commit", "-am", "Context drift"]); git(f.repo, ["push", "origin", "main"]);
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), f.good, f.gh);
  const state = await batch.build(`12@${clean.slice(0, 9)},13@${conflict}`);
  expect(state.rows.map((row) => row.status)).toEqual(["clean", "deferred"]);
  expect(state.branch).toMatch(/^batch\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(batch.read().branch).toBe(state.branch);
  expect(readWorktreeProvenance(state.work)).toMatchObject({ creator: "merge-batch", id: state.branch });
  expect(patchId(state.work, `${state.tip}^`, state.tip)).toBe(patchId(f.repo, f.base, clean));
  expect(git(state.work, ["show", `${state.tip}:story.txt`])).toStartWith("first\nsecond changed\nthird\nnew fourth");
  expect(git(f.repo, ["symbolic-ref", "--short", "HEAD"])).toBe("main");
  expect(git(state.work, ["symbolic-ref", "HEAD"])).toBe(`refs/heads/${state.branch}`);
  expect(git(state.work, ["rev-list", "--count", `${state.base}..HEAD`])).toBe("1");
});

test("a clean squash with a partial overlap is deferred because the reviewed patch changed", async () => {
  const f = fixture();
  const a = f.addPr(12, "a.txt", "shared");
  f.addPr(13, "a.txt", "shared");
  git(f.repo, ["checkout", "topic-13"]);
  writeFileSync(join(f.repo, "b.txt"), "extra");
  git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "Extra change"]);
  const b = git(f.repo, ["rev-parse", "HEAD"]);
  f.views.get(13)!.headRefOid = b;
  git(f.repo, ["push", "origin", `${b}:refs/pull/13/head`]); git(f.repo, ["checkout", "main"]);
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), f.good, f.gh);
  const state = await batch.build(`12@${a},13@${b}`);
  expect(state.rows[1]!.status).toBe("deferred");
  expect(state.rows[1]!.detail).toBe("changed patch");
  expect(existsSync(join(state.work, "b.txt"))).toBe(false);
});

test("preflight drops moved, draft and wrong-base heads without applying them", async () => {
  const f = fixture();
  const sha = f.addPr(12, "a.txt", "feature");
  f.views.get(12)!.isDraft = true;
  const batch = new MergeBatch(f.repo, join(f.root, "merge-batch.json"), f.good, f.gh);
  expect((await batch.build(`12@${sha}`)).rows[0]!.status).toBe("head-moved");
});
