import { describe, expect, test } from "bun:test";

import { readsKeyboard } from "./DocumentPanes";
import { isPagePicture } from "./ImagePane";
import { shortNames } from "./previewQueue";
import { endingsOf, folderEndingsOf, shortName } from "./shortName";

/* The small rules a preview decides by, apart from the panes that use them. */

test("a page taken whole is read from its top; a screen, a photograph and a wide picture are seen whole", () => {
  const desktop = { width: 1440, height: 852 };
  const phone = { width: 390, height: 796 };
  const page = (width: number, height: number, room = desktop) => isPagePicture({ width, height }, room);
  expect(page(1170, 9000)).toBe(true);
  expect(page(1170, 9000, phone)).toBe(true);
  expect(page(2880, 7200)).toBe(true);
  /* A phone's screen, a computer's, a photograph on its side, a strip. */
  for (const [width, height] of [[1170, 2532], [2880, 1800], [3000, 4500], [4800, 700]] as const) {
    expect(page(width, height)).toBe(false);
    expect(page(width, height, phone)).toBe(false);
  }
  /* A narrow picture that its room holds is no page, and nothing is decided before both are measured. */
  expect(page(120, 600)).toBe(false);
  expect(page(1170, 9000, { width: 0, height: 0 })).toBe(false);
});

describe("short names", () => {
  test("a name alone where it is alone, and as many folders as tell two apart", () => {
    expect(shortNames(["src/a/index.ts", "src/b/index.ts", "docs/guide.md"])).toEqual(["a/index.ts", "b/index.ts", "guide.md"]);
    expect(shortNames(["one/x/index.ts", "two/x/index.ts", "two/y/index.ts"])).toEqual(["one/x/index.ts", "two/x/index.ts", "y/index.ts"]);
  });

  test("one path given twice, and a file at the root, end the search", () => {
    expect(shortNames(["a/b.ts", "a/b.ts"])).toEqual(["b.ts", "b.ts"]);
    expect(shortNames(["b.ts", "a/b.ts"])).toEqual(["b.ts", "a/b.ts"]);
  });
});

describe("a name in a line that is too short for it", () => {
  /* Every letter is 10 px wide, and so is the ellipsis. */
  const cut = (name: string, room: number, folder = false) =>
    shortName(name, { room, dots: 10, width: (from, to) => (to - from) * 10, endings: folder ? folderEndingsOf(name) : endingsOf(name), share: folder ? 0.75 : 0.5 });

  test("keeps its beginning and an ending that starts at a separator", () => {
    expect(cut("whole-page-of-every-recorded-query-1170.png", 300)).toBe("whole-page-of-every…-1170.png");
    expect(cut("a-really-long-name-of-the-ranking-tests.test.ts", 300)).toBe("a-really-long-n…-tests.test.ts");
    /* In a narrower line a shorter ending leaves the beginning its half. */
    expect(cut("a-really-long-name-of-the-ranking-tests.test.ts", 200)).toBe("a-really-lo….test.ts");
  });

  test("never takes more than the room, and never ends the beginning at a separator", () => {
    for (let room = 40; room < 400; room += 10) {
      const short = cut("queries-of-the-week-and-of-the-month-30.json", room);
      expect(short.length * 10).toBeLessThanOrEqual(room);
      expect(short).toContain("…");
      expect(short).not.toMatch(/[-_./ ]…/);
    }
  });

  test("a name without a separator keeps its last letters, and one with no room for them only its beginning", () => {
    expect(cut("averylongnamewithoutanyplacetocutat", 200)).toBe("averylongna…etocutat");
    expect(cut("averylongnamewithoutanyplacetocutat", 80)).toBe("averylo…");
  });

  test("a folder keeps its last part, or the end of it where that is too long", () => {
    expect(cut("src/components/kanban/recorded-queries", 300, true)).toBe("src/componen…/recorded-queries");
    expect(cut("src/components/kanban/recorded-queries", 180, true)).toBe("src/compo…-queries");
  });

  test("no room for a few letters leaves nothing, not a lone ellipsis", () => {
    expect(cut("src/lib/search", 40, true)).toBe("src…");
    for (const room of [0, 10, 20, 30]) expect(cut("src/lib/search", room, true)).toBe("");
  });
});

test("a page keeps the keyboard only when it has a use for it", () => {
  for (const source of ["<input name=q>", "<div contenteditable>", "addEventListener('keydown', go)", "document.createElement('textarea')", '<script src="app.js"></script>']) expect(readsKeyboard(source)).toBe(true);
  for (const source of ["<h1>Report</h1><table><tr><td>1</table>", "<script>draw()</script>", '<script src="https://cdn.example/chart.js"></script>']) expect(readsKeyboard(source)).toBe(false);
});
