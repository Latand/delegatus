import { describe, expect, test } from "bun:test";

import type { LaneChangeFile } from "@/lib/pipelines/laneChanges";
import type { Pipeline } from "@/lib/pipelines/types";
import type { AlbumItem } from "@/lib/taskAlbum/album";
import { diffFromGitFilePatch } from "@/components/feed/diff";
import { numberRows } from "@/lib/laneReview/model";
import { facesOf, laneFileOf, pictureFileOf, skippedBefore } from "./LaneFileView";
import { inReadingOrder, lanePictures, laneWords, wantsTaskPictures } from "./laneStory";
import { pictureRows } from "./pictureRows";

/* What the first page of a lane's review is made of. */

const file = (path: string, over: Partial<LaneChangeFile> = {}) => ({ path, op: "update", added: 1, removed: 0, binary: false, ...over }) as LaneChangeFile;
const attempt = (at: string, access: "read-only" | "read-write", report: Record<string, unknown>) => ({ n: 1, effectiveRole: { access }, report: { at, verdict: {}, ...report } });
const lane = (...attempts: unknown[]) => ({ id: "lane", runs: [{ stageId: "s", attempts }] }) as unknown as Pipeline;
const told = (headline: string, left = "") => ({ taskSummary: { headline, text: "Text.", left } });

describe("the words", () => {
  test("the newest stage that writes speaks, and a reader's later report does not", () => {
    const words = laneWords(lane(
      attempt("2026-10-23T08:00:00Z", "read-write", told("First")),
      attempt("2026-10-23T09:00:00Z", "read-write", told("Second", " Check it. ")),
      attempt("2026-10-23T10:00:00Z", "read-only", told("Reviewed")),
    ));
    expect(words).toEqual({ headline: "Second", text: "Text.", left: "Check it." });
  });

  test("a lane whose stages only read speaks through them", () => {
    expect(laneWords(lane(attempt("2026-10-23T10:00:00Z", "read-only", told("Reviewed"))))?.headline).toBe("Reviewed");
  });

  test("without a summary for people: the result, then the opening of the report, then nothing", () => {
    expect(laneWords(lane(attempt("2026-10-23T08:00:00Z", "read-write", { result: "Done.", summary: "Long.\n\nMore." })))).toEqual({ headline: "Done.", text: null, left: null });
    expect(laneWords(lane(attempt("2026-10-23T08:00:00Z", "read-write", { summary: "Long.\n\nMore." })))).toEqual({ headline: null, text: "Long.", left: null });
    expect(laneWords(lane({ n: 1, effectiveRole: { access: "read-write" } }))).toBeNull();
  });
});

describe("the pictures", () => {
  const framed = lane(attempt("2026-10-23T08:00:00Z", "read-only", { verdict: { frames: [{ path: "after/board-390.png", width: 390 }, { path: "after/board-1440.png", width: 1440 }] } }));
  const album = [{ id: "a", name: "board-1440.png", src: "/a", source: { stage: { pipelineId: "lane" } } }, { id: "b", name: "other.png", src: "/b", source: { stage: { pipelineId: "another" } } }] as unknown as AlbumItem[];

  test("the reported screens the task still holds, then the committed pictures, each once", () => {
    const pictures = lanePictures({ pipeline: framed, taskId: "t", head: "h", files: [file("docs/board-1440.png", { binary: true }), file("docs/new.png", { binary: true }), file("docs/gone.png", { op: "delete" })], album });
    expect(pictures.map(({ name }) => name)).toEqual(["board-1440.png", "new.png"]);
    /* A reported screen the lane also committed is that file, and opens as one. */
    expect(pictures[0]!.path).toBe("docs/board-1440.png");
    expect(lanePictures({ pipeline: framed, taskId: "t", head: "h", files: [], album })).toMatchObject([{ name: "board-1440.png", src: "/a", path: null }]);
  });

  test("a picture outside the branch is asked for as any link to it is; one kept inside a conversation is only its bytes", () => {
    expect(pictureFileOf("board.png", "/api/artifact?path=%2Fe%2Fboard.png&taskId=t-1")).toMatchObject({ path: "/e/board.png", grant: { taskId: "t-1" } });
    expect(pictureFileOf("board.png", "/api/artifact?path=%2Fe%2Fboard.png")).not.toHaveProperty("source");
    expect(pictureFileOf("pasted.png", "/api/images/7")).toMatchObject({ path: "pasted.png", source: { contentUrl: "/api/images/7" } });
  });

  test("the reported screens hold their places while the task's pictures are read", () => {
    const pictures = lanePictures({ pipeline: framed, taskId: "t", head: "h", files: [], album: null });
    expect(pictures.map(({ src }) => src)).toEqual([null, null]);
    expect(pictures[0]!.ratio).toBeLessThan(pictures[1]!.ratio);
  });

  test("a lane with no picture of its own shows what its agents did, and no other lane's", () => {
    expect(wantsTaskPictures(lane(), [file("src/a.ts")])).toBe(true);
    expect(wantsTaskPictures(lane(), [file("docs/new.png")])).toBe(false);
    expect(lanePictures({ pipeline: lane(), taskId: "t", head: "h", files: [], album }).map(({ name }) => name)).toEqual(["board-1440.png"]);
  });
});

test("files read as a person would: what changed, what is new, what is gone, and in each documents, code, pictures, the rest", () => {
  const paths = ["a.bin", "b.png", "c.ts", "docs/d.md", "e.ts"];
  expect(inReadingOrder([file("gone.md", { op: "delete" }), ...paths.map((path) => file(path))]).map(({ path }) => path)).toEqual(["docs/d.md", "c.ts", "e.ts", "b.png", "a.bin", "gone.md"]);
  expect(inReadingOrder([file("new.md", { op: "add" }), file("old.md", { op: "delete" }), file("b.png")]).map(({ path }) => path)).toEqual(["b.png", "new.md", "old.md"]);
});

test("a picture and a new document open as themselves, a changed one on its lines, a deleted file only on its lines", () => {
  const faces = (entry: LaneChangeFile, taskId: string | null = "t") => facesOf(entry, laneFileOf(taskId, "lane", "h", entry));
  expect(faces(file("a.png", { binary: true }))).toEqual(["look"]);
  expect(faces(file("a.pdf"))).toEqual(["look"]);
  expect(faces(file("a.md", { op: "add" }))).toEqual(["look", "lines"]);
  expect(faces(file("a.md"))).toEqual(["lines", "look"]);
  expect(faces(file("a.ts"))).toEqual(["lines"]);
  expect(faces(file("a.png", { binary: true, op: "delete" }))).toEqual(["lines"]);
  /* A lane that belongs to no task has no address for its files. */
  expect(faces(file("a.png", { binary: true }), null)).toEqual(["lines"]);
});

test("the gap before a hunk is the number of lines nobody touched", () => {
  const patch = ["@@ -10,3 +10,4 @@", " ten", "+ten and a half", " eleven", " twelve", "@@ -40,2 +41,1 @@", "-forty", " forty one", ""].join("\n");
  const rows = numberRows(diffFromGitFilePatch("a.ts", "update", patch).hunks);
  const gaps = rows.flatMap((row, at) => (row.start ? [skippedBefore(rows, at)] : []));
  expect(gaps).toEqual([9, 27]);
});

describe("the rows of pictures", () => {
  const computer = { width: 936, room: 480, most: 2, low: 150, high: 360, gap: 8 } as const;
  const phone = { width: 358, room: 300, most: 1, low: 104, high: 200, gap: 8 } as const;
  const across = (widths: readonly number[]) => widths.reduce((sum, width) => sum + width, 0) + 8 * (widths.length - 1);

  test("several end where the column ends, in the height they are given, and none stands alone", () => {
    for (const shapes of [[1.6, 1.6, 1.6], [1.6, 0.47, 1.6, 0.47, 1.6], [0.47, 0.47, 0.47, 0.47, 0.47, 1.6, 1.6], [1.6, 1.6, 1.6, 1.6, 1.6, 1.6, 1.6]]) {
      const rows = pictureRows(shapes, computer);
      for (const row of rows) {
        expect(row.widths.length).toBeGreaterThan(1);
        expect(row.height).toBeGreaterThanOrEqual(149);
        expect(across(row.widths)).toBeCloseTo(936, 5);
      }
      expect(rows.reduce((sum, row) => sum + row.height, 8 * (rows.length - 1))).toBeLessThanOrEqual(480);
      expect(rows.flatMap((row) => row.widths).length).toBeLessThanOrEqual(shapes.length);
    }
  });

  test("less room means lower rows, then fewer pictures", () => {
    const many = [1.6, 1.6, 1.6, 1.6, 1.6, 1.6, 1.6];
    expect(pictureRows(many, computer)).toHaveLength(2);
    const [only, ...none] = pictureRows(many, { ...computer, room: 200 });
    expect(none).toEqual([]);
    expect(only!.height).toBeLessThanOrEqual(200);
    expect(only!.widths.length).toBeLessThan(many.length);
  });

  test("a lone picture has its own shape; only a page taken whole and a strip show their start", () => {
    expect(pictureRows([1.6], computer)).toEqual([{ height: 360, widths: [576] }]);
    expect(pictureRows([1.6], { ...computer, room: 250 })).toEqual([{ height: 250, widths: [400] }]);
    expect(pictureRows([0.46], computer)).toEqual([{ height: 360, widths: [166] }]);
    expect(pictureRows([1.6], { ...phone, high: 300 })).toEqual([{ height: 224, widths: [358] }]);
    expect(pictureRows([0.13], computer)).toEqual([{ height: 360, widths: [158] }]);
    expect(pictureRows([6.86], computer)).toEqual([{ height: 136, widths: [936] }]);
    expect(pictureRows([6.86], phone)).toEqual([{ height: 96, widths: [358] }]);
  });

  test("a row held low is filled while half of every picture is seen, and past that its pictures stay whole", () => {
    const [cut] = pictureRows([0.46, 0.46], phone);
    expect(cut!.height).toBe(200);
    expect(across(cut!.widths)).toBeCloseTo(358, 5);
    const [whole] = pictureRows([0.46, 0.46], computer);
    expect(whole!.height).toBe(360);
    expect(whole!.widths.map(Math.round)).toEqual([166, 166]);
  });

  test("a phone keeps one row, and nothing gives nothing", () => {
    expect(pictureRows([1.6, 0.47, 1.6, 0.47, 1.6], phone)).toHaveLength(1);
    expect(pictureRows([], computer)).toEqual([]);
    expect(pictureRows([1.6], { ...computer, width: 0 })).toEqual([]);
  });
});
