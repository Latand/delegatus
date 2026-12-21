/* What the build reads from the committed captions and how it names the
   files it copies (landing/site/build.ts). */
import path from "node:path";

/* Cue texts of a WebVTT file with their start in seconds. */
export function readCues(vtt: string): { start: number; text: string }[] {
  const cues: { start: number; text: string }[] = [];
  for (const block of vtt.replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => line.includes("-->"));
    if (at < 0) continue;
    /* Hours are optional in WebVTT: mm:ss.ttt or hh:mm:ss.ttt. */
    const start = lines[at]!.trim().split(/\s+/)[0]!.split(":").reduce((total, part) => total * 60 + Number(part), 0);
    cues.push({ start, text: lines.slice(at + 1).join(" ").trim() });
  }
  return cues;
}

/* Each chapter's narration: the cues that start at or after it and before the next. */
export function chapterText(cues: { start: number; text: string }[], chapters: number[]): string[] {
  const text = chapters.map(() => [] as string[]);
  for (const cue of cues) {
    const index = chapters.findLastIndex((start) => start <= cue.start + 1e-6);
    if (index >= 0) text[index]!.push(cue.text);
  }
  return text.map((parts) => parts.join(" "));
}

export function hashedName(file: string, digest: string): string {
  const ext = path.extname(file);
  return `${path.basename(file, ext)}.${digest.slice(0, 12)}${ext}`;
}
