import { expect, test } from "bun:test";

import { isMergeBatchHead, isMergeBatchRunBranch, mergeBatchTitle, parseMergeBatchTitle } from "./mergeBatchTitle";

/* The merge batch's title is a contract between `scripts/merge-batch.ts`,
   which writes it, and the «Готово» projection, which reads which closed PRs
   landed through it (docs/design/done-section.md §2.1). */

test("the batch title names its PRs in order, and the parser reads back exactly those numbers", () => {
  expect(mergeBatchTitle([2699, 2708, 2710])).toBe("Merge batch: #2699, #2708, #2710");
  expect(parseMergeBatchTitle("Merge batch: #2699, #2708, #2710")).toEqual([2699, 2708, 2710]);
  expect(parseMergeBatchTitle(mergeBatchTitle([7]))).toEqual([7]);
});

test("any other title names no batch members", () => {
  for (const title of ["Fix the merge batch: #12", "Merge batch: #12, and more", "Merge batch: 12", "Merge batch: ", "", null, undefined]) {
    expect(parseMergeBatchTitle(title)).toEqual([]);
  }
});

test("a merger carrier recognizes generated heads and historical named heads", () => {
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  expect(isMergeBatchHead(`batch/${id}`)).toBe(true);
  expect(isMergeBatchHead(`merge-batch/${id}`)).toBe(true);
  expect(isMergeBatchHead("merge-batch/one")).toBe(true);
  expect(isMergeBatchHead("batch/one")).toBe(false);
  expect(isMergeBatchHead(`batch/${id}/extra`)).toBe(false);
  expect(isMergeBatchHead("pipeline/merge-batch-fix")).toBe(false);
});

test.each(["batch", "merge-batch"])("stored %s branches require one lowercase UUID segment", prefix => {
  const id = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb";
  expect(isMergeBatchRunBranch(`${prefix}/${id}`)).toBe(true);
  for (const ref of [`${prefix}/named`, `${prefix}/${id.toUpperCase()}`, `${prefix}/${"-".repeat(36)}`,
    `${prefix}/${id}/extra`, `refs/heads/${prefix}/${id}`, `${prefix}/${id}\n`]) {
    expect(isMergeBatchRunBranch(ref)).toBe(false);
  }
});
