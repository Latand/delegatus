import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { createLaneRepo, LANE_BRANCH, type LaneRepo } from "@/lib/laneReview/gitFixture";
import { numberRows } from "@/lib/laneReview/model";
import { createTaskFilesCaches } from "@/lib/taskFiles/cache";
import { laneFiles, resolveFile } from "@/lib/taskFiles/files";
import { realExec } from "@/lib/workflows/provision";
import { laneChangeSummary, laneFileDiff, laneFileVersion, resolveLaneRevisions, type LaneChangeSummary } from "./laneChanges";
import type { Pipeline } from "./types";

const repos: LaneRepo[] = [];
const repo = () => {
  const created = createLaneRepo();
  repos.push(created);
  return created;
};
afterEach(() => {
  for (const created of repos.splice(0)) created.cleanup();
});

const summaryOf = async (pipeline: Pipeline): Promise<LaneChangeSummary> => {
  const summary = await laneChangeSummary(pipeline, realExec);
  if ("error" in summary) throw new Error(summary.error);
  return summary;
};

describe("laneChangeSummary", () => {
  test("lists each op against the merge base, with numstat counts and the binary file", async () => {
    const lane = repo();
    const summary = await summaryOf(lane.pipeline());
    expect(summary.base).toBe(lane.git("rev-parse", "refs/remotes/origin/main"));
    expect(summary.head).toBe(lane.git("rev-parse", `refs/heads/${LANE_BRANCH}`));
    expect(summary.baseSource).toBe("merge-base");
    expect(summary.headSource).toBe("branch");
    expect(summary.files).toEqual([
      { path: "assets/logo.bin", op: "update", added: 0, removed: 0, binary: true },
      { path: "src/added.ts", op: "add", added: 1, removed: 0, binary: false },
      { path: "src/app.ts", op: "update", added: 2, removed: 1, binary: false },
      { path: "src/gone.ts", op: "delete", added: 0, removed: 1, binary: false },
    ]);
    expect(summary).toMatchObject({ total: 4, truncated: false, uncommitted: 0, branch: LANE_BRANCH, baseBranch: "main" });
  });

  test("without a pull request every filename and count survives the task album cap", async () => {
    const lane = repo();
    lane.git("checkout", "-q", LANE_BRANCH);
    for (let i = 0; i < 201; i += 1) lane.write(`many/f${String(i).padStart(3, "0")}.txt`, `${i}\n`);
    lane.commit("many files");
    const summary = await summaryOf(lane.pipeline());
    expect(summary.total).toBe(205);
    expect(summary.files.length).toBe(205);
    expect(summary.added).toBe(204);
    expect(summary.removed).toBe(2);
    expect(summary.diffs).toBeNull();
  });

  for (const landing of ["--no-ff", "--ff-only"]) {
    test(`refresh, landing (${landing}) and branch deletion preserve the inline review and task files`, async () => {
      const lane = repo();
      lane.git("checkout", "-q", LANE_BRANCH);
      lane.git("restore", "--source=main", "assets/logo.bin");
      lane.commit("text only");
      lane.git("checkout", "-q", "main");
      lane.write("README.md", "main moved\n".repeat(401));
      const base = lane.commit("main moves");
      lane.git("update-ref", "refs/remotes/origin/main", base);
      lane.git("checkout", "-q", LANE_BRANCH);
      lane.git("merge", "-q", "--no-edit", "main");
      const head = lane.git("rev-parse", "HEAD");
      const pipeline = lane.pipeline({ lastPassedCommit: head });
      const before = await summaryOf(pipeline);
      const paths = ["src/added.ts", "src/app.ts", "src/gone.ts"];
      expect(before).toMatchObject({ base, head, total: 3, added: 3, removed: 2 });
      expect(before.diffs?.map(file => file.path)).toEqual(paths);
      const check = async (headSource: "branch" | "last-passed") => {
        expect(await summaryOf(pipeline)).toEqual({ ...before, headSource });
        const deps = { exec: realExec, caches: createTaskFilesCaches() };
        const listed = await laneFiles(pipeline, deps);
        if (listed.status !== "ok") throw new Error(listed.reason);
        expect(listed).toMatchObject({ base, head, headSource, total: 3 });
        expect(listed.files.map(file => file.path).sort()).toEqual(paths);
        for (const file of before.files) expect(listed.files.find(row => row.path === file.path)).toMatchObject(file);
        expect(await resolveFile(pipeline, head, "README.md", deps)).toMatchObject({ code: "not-listed" });
      };
      await check("branch");
      lane.git("checkout", "-q", "main");
      lane.git("merge", "-q", "--no-edit", landing, LANE_BRANCH);
      lane.git("update-ref", "refs/remotes/origin/main", "HEAD");
      await check("branch");
      lane.git("branch", "-D", LANE_BRANCH);
      lane.write("later.txt", "after landing\n");
      lane.git("update-ref", "refs/remotes/origin/main", lane.commit("later"));
      await check("last-passed");

      for (const flag of ["--merges", "--count"]) {
        const exec: typeof realExec = (...args) => args[1].includes(flag)
          ? { code: 124, stderr: "", stdout: "" } : realExec(...args);
        expect(await laneChangeSummary(pipeline, exec)).toMatchObject({ code: "git_failed" });
      }
    });
  }

  test("a swept lane keeps its own inline interval when the fetched base lags or includes its work", async () => {
    const lane = repo();
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.write("earlier.txt", "earlier work\n".repeat(401));
    const baseRef = lane.commit("before this lane");
    lane.write("only.txt", "one\ntwo\n");
    const lastPassedCommit = lane.commit("this lane");
    lane.git("checkout", "-q", "--detach");
    lane.git("branch", "-D", LANE_BRANCH);
    lane.write("later.txt", "later work\n");
    const landed = lane.commit("after landing");
    const pipeline = lane.pipeline({ baseRef, lastPassedCommit });
    for (const fetched of ["main", baseRef, lastPassedCommit, landed]) {
      lane.git("update-ref", "refs/remotes/origin/main", fetched);
      const summary = await summaryOf(pipeline);
      expect(summary).toMatchObject({ base: baseRef, head: lastPassedCommit, headSource: "last-passed", total: 1, added: 2, removed: 0 });
      expect(summary.files.map(file => file.path)).toEqual(["only.txt"]);
      expect(summary.diffs?.map(file => file.path)).toEqual(["only.txt"]);
    }
  });

  test("an unrelated start or a failed ancestry check cannot authorize a comparison after landing", async () => {
    const lane = repo();
    lane.git("update-ref", "refs/remotes/origin/main", LANE_BRANCH);
    lane.write("other.txt", "outside\n");
    const unrelated = lane.commit("outside the lane");
    expect(await laneChangeSummary(lane.pipeline({ baseRef: unrelated }), realExec)).toMatchObject({ code: "base_unavailable" });
    const exec: typeof realExec = (...args) => args[1].includes("--is-ancestor")
      ? { code: 124, stderr: "", stdout: "" } : realExec(...args);
    expect(await laneChangeSummary(lane.pipeline(), exec)).toMatchObject({ code: "git_failed" });
  });

  test("a deleted branch falls back to the last passed commit", async () => {
    const lane = repo();
    const tip = lane.git("rev-parse", `refs/heads/${LANE_BRANCH}`);
    lane.git("branch", "-D", LANE_BRANCH);
    const revisions = await resolveLaneRevisions(lane.pipeline({ lastPassedCommit: tip }), realExec);
    expect(revisions).toMatchObject({ head: tip, headSource: "last-passed", baseSource: "merge-base" });
    expect(await resolveLaneRevisions(lane.pipeline(), realExec)).toMatchObject({ code: "head_unavailable" });
  });

  test("with no fetched base branch the base is baseRef", async () => {
    const lane = repo();
    lane.git("update-ref", "-d", "refs/remotes/origin/main");
    const pipeline = lane.pipeline();
    expect(await resolveLaneRevisions(pipeline, realExec)).toMatchObject({ base: pipeline.baseRef, baseSource: "base-ref" });
    expect(await resolveLaneRevisions(lane.pipeline({ baseRef: "no-such-ref" }), realExec)).toMatchObject({ code: "base_unavailable" });
  });

  test("counts uncommitted paths in a worktree that still exists, and lists none of them", async () => {
    const lane = repo();
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.git("restore", "--source=main", "assets/logo.bin");
    lane.commit("text only");
    lane.write("scratch.txt", "not committed\n");
    const summary = await summaryOf(lane.pipeline({ worktreeDir: lane.dir }));
    expect(summary.uncommitted).toBe(1);
    expect(summary.files.map((file) => file.path)).not.toContain("scratch.txt");
  });
});

describe("laneFileDiff", () => {
  for (const change of ["file to directory", "directory to file", "file to symlink"] as const) {
    test(`${change}: the summary and single-file read contain exactly their own rows`, async () => {
      const lane = repo();
      lane.git("checkout", "-q", LANE_BRANCH);
      const reverse = change === "directory to file";
      const link = change === "file to symlink";
      const before = reverse ? "item/child" : "item";
      const after = reverse || link ? "item" : "item/child";
      lane.write(before, "original\n");
      const baseRef = lane.commit("before replacement");
      lane.git("rm", "-q", before);
      if (link) fs.symlinkSync("target", path.join(lane.dir, after));
      else lane.write(after, "replacement\n");
      lane.commit("replace item");
      const pipeline = lane.pipeline({ baseRef });
      const { base, head, total, added, removed, diffs } = await summaryOf(pipeline);
      expect({ total, added, removed }).toEqual({ total: link ? 1 : 2, added: 1, removed: 1 });
      const expected = link ? { item: ["-original", "+target"] } : { [before]: ["-original"], [after]: ["+replacement"] };
      expect(diffs?.map(diff => diff.path).sort()).toEqual(Object.keys(expected).sort());
      for (const [file, lines] of Object.entries(expected)) {
        const direct = await laneFileDiff(pipeline, base, head, file, realExec);
        if ("error" in direct) throw new Error(direct.error);
        expect(direct).toEqual(diffs!.find(diff => diff.path === file)!);
        expect(numberRows(direct.hunks).map(({ line }) => line.t + line.text)).toEqual(lines);
      }
    });
  }

  test("reads one file over exactly the pair, numbered from git's hunk headers", async () => {
    const lane = repo();
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.git("restore", "--source=main", "assets/logo.bin");
    lane.commit("text only");
    const { base, head } = await summaryOf(lane.pipeline());
    const diff = await laneFileDiff(lane.pipeline(), base, head, "src/app.ts", realExec);
    if ("error" in diff) throw new Error(diff.error);
    expect(diff.hunks.map((hunk) => hunk.header)).toEqual(["-2,7 +2,7 @@ line 1", "-23,6 +23,7 @@ line 22"]);
    expect({ added: diff.added, removed: diff.removed, op: diff.op, binary: diff.binary }).toEqual({ added: 2, removed: 1, op: "update", binary: false });
    const rows = numberRows(diff.hunks);
    const numbers = (text: string) => {
      const row = rows.find((candidate) => candidate.line.text === text);
      return [row?.line.t, row?.old ?? null, row?.new ?? null];
    };
    expect(numbers("line 5")).toEqual(["-", 5, null]);
    expect(numbers("line five")).toEqual(["+", null, 5]);
    expect(numbers("line 25b")).toEqual(["+", null, 26]);
    expect(numbers("line 26")).toEqual([" ", 26, 27]);
  });

  test("a binary file has no rows", async () => {
    const lane = repo();
    const summary = await summaryOf(lane.pipeline());
    const { base, head } = summary;
    expect(await laneFileDiff(lane.pipeline(), base, head, "assets/logo.bin", realExec)).toMatchObject({ code: "summary_only" });
    const before = await laneFileVersion(lane.pipeline(), base, head, base, "assets/logo.bin", realExec, summary.files);
    const after = await laneFileVersion(lane.pipeline(), base, head, head, "assets/logo.bin", realExec, summary.files);
    expect(Buffer.isBuffer(before) && before.equals(Buffer.from([0, 1, 2, 3, 0, 255]))).toBe(true);
    expect(Buffer.isBuffer(after) && after.equals(Buffer.from([0, 9, 9, 9, 0, 255]))).toBe(true);
    expect(await laneFileVersion(lane.pipeline(), base, head, head, "README.md", realExec, summary.files)).toMatchObject({ code: "path_not_changed" });
    expect(await laneFileVersion(lane.pipeline(), base, head, base, "src/added.ts", realExec, summary.files)).toMatchObject({ code: "git_failed" });
    expect(await laneFileVersion(lane.pipeline(), base, head, "0".repeat(40), "assets/logo.bin", realExec, summary.files)).toMatchObject({ code: "git_failed" });
    lane.git("checkout", "-q", "main");
    lane.write("assets/logo.bin", Buffer.from([4, 4, 4]));
    const outsidePair = lane.commit("unrelated binary revision");
    lane.git("checkout", "-q", LANE_BRANCH);
    expect(await laneFileVersion(lane.pipeline(), base, head, outsidePair, "assets/logo.bin", realExec, summary.files)).toMatchObject({ code: "git_failed" });
  });

  test("refuses a path the pair does not change, including pathspec magic and a parent path", async () => {
    const lane = repo();
    const { base, head } = await summaryOf(lane.pipeline());
    fs.writeFileSync(path.join(lane.dir, "..", `${path.basename(lane.dir)}-outside`), "outside\n");
    try {
      for (const hostile of [":(glob)*", "*", "../x", `../${path.basename(lane.dir)}-outside`, "src", "README.md"]) {
        expect(await laneFileDiff(lane.pipeline(), base, head, hostile, realExec)).toMatchObject({ code: "path_not_changed" });
      }
    } finally {
      fs.rmSync(path.join(lane.dir, "..", `${path.basename(lane.dir)}-outside`), { force: true });
    }
  });

  test("refuses a pair that is not two full commit ids", async () => {
    const lane = repo();
    const { head } = await summaryOf(lane.pipeline());
    expect(await laneFileDiff(lane.pipeline(), "HEAD~1", head, "src/app.ts", realExec)).toMatchObject({ code: "git_failed" });
  });
});

describe("review budget", () => {
  function change(files: number, lines: number, content?: string | Buffer) {
    const lane = repo();
    lane.git("checkout", "-q", LANE_BRANCH);
    lane.git("restore", "--source=main", "--staged", "--worktree", ".");
    for (let i = 1; i <= files; i++) lane.write(`part-${i}.txt`, i === 1 ? content ?? "first\n".repeat(lines - files + 1) : "next\n");
    lane.commit("review sample");
    return lane;
  }

  test("all 10 files and 400 changed lines are available together", async () => {
    const lane = change(10, 400);
    const summary = await summaryOf(lane.pipeline());
    expect(summary).toMatchObject({ added: 400, removed: 0, total: 10 });
    expect(summary.diffs).toHaveLength(10);
    expect(summary.diffs!.flatMap(file => file.hunks.flatMap(hunk => hunk.lines))).toHaveLength(400);
    expect(summary.diffs!.every(file => !file.truncated)).toBe(true);
  });

  for (const [label, count, lines, content] of [
    ["11 files", 11, 11, undefined],
    ["401 lines", 1, 401, undefined],
    ["one binary", 1, 0, Buffer.from([0, 1, 2])],
    ["one huge line", 1, 1, "x".repeat(2 ** 20)],
  ] as const) {
    test(`${label}: neither the summary nor a direct request reads any patch`, async () => {
      const lane = change(count, lines, content);
      const calls: string[][] = [];
      const exec: typeof realExec = (...args) => { calls.push(args[1]); return realExec(...args); };
      const pipeline = lane.pipeline();
      const summary = await laneChangeSummary(pipeline, exec);
      if ("error" in summary) throw new Error(summary.error);
      expect(summary).toMatchObject({ total: count, added: lines, removed: 0, diffs: null, pullRequest: null });
      expect(summary.files).toHaveLength(count);
      expect(await laneFileDiff(pipeline, summary.base, summary.head, "part-1.txt", exec)).toMatchObject({ code: "summary_only" });
      expect(calls.filter(args => args.includes("--numstat"))).toHaveLength(2);
      for (const args of calls) {
        if (args.includes("diff")) {
          expect(args.includes("--numstat") || args.includes("--name-status")).toBe(true);
          expect(args.some(arg => /^(-[puU]|--patch)/.test(arg))).toBe(false);
        } else expect(["rev-parse", "merge-base", "ls-tree"]).toContain(args.find(arg => !arg.startsWith("-"))!);
      }
    });
  }

  test("400 separated additions keep every hunk and context row", async () => {
    const source = Array.from({ length: 3_200 }, (_, i) => `row ${i}\n`);
    const lane = change(1, 1, source.join(""));
    lane.git("update-ref", "refs/remotes/origin/main", lane.git("rev-parse", "HEAD"));
    lane.write("part-1.txt", source.map((row, i) => i % 8 === 4 ? `new ${i}\n${row}` : row).join(""));
    lane.commit("separated additions");
    const { diffs } = await summaryOf(lane.pipeline());
    expect(diffs?.[0]?.hunks).toHaveLength(400);
    expect(diffs?.[0]?.truncated).toBe(false);
    expect(diffs?.[0]?.hunks.at(-1)?.lines[3]).toMatchObject({ t: "+", text: "new 3196" });
  });

  test("missing counts or unverifiable blob sizes never authorize a patch", async () => {
    const lane = change(1, 1);
    for (const missing of ["--numstat", "ls-tree"]) {
      let patches = 0;
      const exec: typeof realExec = (...args) => {
        if (args[1].includes(missing)) return { code: 0, stdout: "", stderr: "" };
        if (args[1].includes("-U3")) patches++;
        return realExec(...args);
      };
      const result = await laneChangeSummary(lane.pipeline(), exec);
      expect(result).toMatchObject(missing === "--numstat" ? { code: "git_failed" } : { diffs: null });
      expect(patches).toBe(0);
    }
  });

  test("a large base blob also blocks a one-line replacement", async () => {
    const lane = change(1, 1, "x".repeat(2 ** 20));
    lane.git("update-ref", "refs/remotes/origin/main", lane.git("rev-parse", "HEAD"));
    lane.write("part-1.txt", "short");
    lane.commit("replace large line");
    expect(await summaryOf(lane.pipeline())).toMatchObject({ added: 1, removed: 1, diffs: null });
  });

  test("a recorded GitHub PR is canonicalized and unrelated URLs do not become buttons", async () => {
    const lane = change(11, 11);
    for (const url of ["https://github.com/example/project/pull/42", "https://elsewhere.invalid/example/project/pull/42", "https://github.com/example/project/issues/42"]) {
      const runs = [{ attempts: [{ report: { provenance: { pullRequest: { url, number: 42 } } } }] }] as unknown as Pipeline["runs"];
      const summary = await summaryOf(lane.pipeline({ runs }));
      expect(summary.pullRequest).toBe(url === "https://github.com/example/project/pull/42" ? url : null);
      expect(summary.files.length).toBe(summary.pullRequest ? 0 : 11);
    }
  });

  test("removed and added lines share one limit, even with a PR on a fork", async () => {
    const lane = change(1, 371);
    lane.git("rm", "-q", "src/app.ts");
    lane.commit("remove thirty lines");
    const pipeline = lane.pipeline({ delivery: { target: { remote: "https://github.com/example/fork", prRepository: "example/project", pr: 42 } } as Pipeline["delivery"] });
    expect(await summaryOf(pipeline)).toMatchObject({
      total: 2, added: 371, removed: 30, diffs: null, files: [], pullRequest: "https://github.com/example/project/pull/42",
    });
  });
});
