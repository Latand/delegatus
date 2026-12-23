import { expect, test } from "bun:test";
import fs from "node:fs";
import { chapterText, hashedName, readCues } from "./filmData";

const film = JSON.parse(fs.readFileSync(new URL("./media/film.json", import.meta.url), "utf8")) as Record<"en" | "uk", { chapters: number[]; captions: string; duration: number; file: string; bytes: number }>;

test("cues keep their start and join their lines, with or without hours", () => {
  const cues = readCues("WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000 line:0%\nfirst\nline\n\n2\n01:02.250 --> 01:03.000\nsecond\n");
  expect(cues).toEqual([{ start: 1.5, text: "first line" }, { start: 62.25, text: "second" }]);
});

test("a cue belongs to the last chapter that starts at or before it", () => {
  const cues = [{ start: 0, text: "a" }, { start: 9.9, text: "b" }, { start: 10, text: "c" }, { start: 25, text: "d" }];
  expect(chapterText(cues, [0, 10, 20, 30])).toEqual(["a b", "c", "d", ""]);
});

test("a copied file carries the start of its hash", () => {
  expect(hashedName("film-en.mp4", "77bfbef482fbf26c09fb92a1f5fa81ce")).toBe("film-en.77bfbef482fb.mp4");
});

test("each language's captions fill all seven chapters and end with the epilogue", () => {
  const last = { en: "Both spellings find the same reports.", uk: "Обидва запити знаходять ті самі звіти." };
  for (const lang of ["en", "uk"] as const) {
    const { chapters, captions, duration, bytes } = film[lang];
    expect(chapters).toHaveLength(7);
    expect(bytes).toBeLessThan(25 * 1024 * 1024);
    const cues = readCues(fs.readFileSync(new URL(`./media/${captions}`, import.meta.url), "utf8"));
    expect(cues.length).toBe(49);
    expect(cues.at(-1)!.start).toBeLessThan(duration);
    const text = chapterText(cues, chapters);
    for (const chapter of text) expect(chapter.length).toBeGreaterThan(40);
    expect(text.at(-1)!.endsWith(last[lang])).toBe(true);
  }
});
