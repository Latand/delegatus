import { describe, expect, test } from "bun:test";

import { diffFromGitFilePatch, type DiffCaps, type FileDiff } from "@/components/feed/diff";
import { numberRows, parseHunkHeader } from "./model";

/* Patches in the exact shape `git diff -U3` prints them. */
const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -2,7 +2,7 @@ line 1",
  " line 2",
  " line 3",
  " line 4",
  "-line 5",
  "+line five",
  " line 6",
  " line 7",
  " line 8",
  "@@ -23,6 +23,7 @@ line 22",
  " line 23",
  " line 24",
  " line 25",
  "+line 25b",
  " line 26",
  " line 27",
  " line 28",
  "",
].join("\n");

const file = (patch: string, caps?: DiffCaps): FileDiff => diffFromGitFilePatch("src/app.ts", "update", patch, caps);

describe("line numbers", () => {
  test("come from git's hunk headers; a context row has both sides", () => {
    expect(parseHunkHeader("-2,7 +2,7 @@ line 1")).toEqual({ old: 2, new: 2 });
    expect(parseHunkHeader("-0,0 +1 @@")).toEqual({ old: 0, new: 1 });
    expect(parseHunkHeader("Update File")).toBeNull();
    const rows = numberRows(file(PATCH).hunks);
    const at = (text: string) => rows.find((row) => row.line.text === text)!;
    expect([at("line 5").old, at("line 5").new]).toEqual([5, undefined]);
    expect([at("line five").old, at("line five").new]).toEqual([undefined, 5]);
    expect([at("line 26").old, at("line 26").new]).toEqual([26, 27]);
    expect([at("line 28").old, at("line 28").new]).toEqual([28, 29]);
  });

  test("rows dropped by a cap leave the numbers of the others as they are", () => {
    const capped = file(PATCH, { files: 1, hunksPerFile: 200, linesPerFile: 8, charsPerLine: 2_000, totalChars: 256_000 });
    expect(capped.truncated).toBe(true);
    const rows = numberRows(capped.hunks);
    expect(rows.length).toBe(8);
    expect(rows.some((row) => row.new === 23)).toBe(false);
    expect(rows.find((row) => row.new === 8)?.line.text).toBe("line 8");
  });

  test("header-like content inside a hunk stays content; git's binary marker is binary", () => {
    const patch = ["--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", "--- a/x", "+++ b/x", ""].join("\n");
    expect(file(patch).hunks[0]!.lines.map((line) => `${line.t}${line.text}`)).toEqual(["--- a/x", "+++ b/x"]);
    expect(file("diff --git a/x b/x\nBinary files a/x and b/x differ\n")).toMatchObject({ binary: true, hunks: [] });
  });

  test("a secret in a line is covered before anybody numbers it", () => {
    /* Assembled, so no credential-shaped line sits in this file. */
    const keyword = ["pass", "word"].join("");
    const secret = ["fixture", "value", "4242"].join("-");
    const rows = numberRows(file(["@@ -1 +1 @@", `-const ${keyword} = "${secret}";`, `+const ${keyword} = process.env.KEY;`, ""].join("\n")).hunks);
    expect(rows[0]!.line.text).toBe(`const ${keyword} = "[redacted]";`);
  });
});
