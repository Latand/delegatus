import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newestCompaction, scanAutoCompactions, wakeCompactionMark, NO_COMPACTION } from "./compactionScan";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
function transcript(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-scan-"));
  directories.push(directory);
  return path.join(directory, "seat.jsonl");
}

const boundary = (preTokens: number, at: string, trigger = "auto") => JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: at,
  compactMetadata: { trigger, preTokens, postTokens: 14_000 } }) + "\n";
const text = (bytes: number) => JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(bytes) } }) + "\n";

describe("automatic compaction scan", () => {
  test("counts automatic boundaries and keeps the newest one, reading only what was appended", () => {
    const file = transcript();
    fs.writeFileSync(file, text(100) + boundary(367_372, "2026-12-18T19:21:47.428Z") + text(100));
    expect(scanAutoCompactions(file)).toEqual({ count: 1, lastPreTokens: 367_372, lastAt: "2026-12-18T19:21:47.428Z", complete: true });
    fs.appendFileSync(file, boundary(200_000, "2026-12-18T20:00:00.000Z", "manual") + boundary(366_783, "2026-12-19T03:25:43.939Z"));
    expect(scanAutoCompactions(file)).toEqual({ count: 2, lastPreTokens: 366_783, lastAt: "2026-12-19T03:25:43.939Z", complete: true });
    // A second read of an unchanged file counts nothing twice.
    expect(scanAutoCompactions(file)?.count).toBe(2);
  });

  test("a row still being written is read once it is complete", () => {
    const file = transcript();
    const row = boundary(367_000, "2026-12-20T01:00:00.000Z");
    fs.writeFileSync(file, text(10) + row.slice(0, 40));
    expect(scanAutoCompactions(file)).toMatchObject({ count: 0, complete: false });
    fs.appendFileSync(file, row.slice(40));
    expect(scanAutoCompactions(file)).toMatchObject({ count: 1, lastPreTokens: 367_000, complete: true });
  });

  test("rows across chunk boundaries and a pasted row longer than a chunk", () => {
    const file = transcript();
    fs.writeFileSync(file, text(1024 * 1024 - 30) + boundary(300_000, "2026-12-20T02:00:00.000Z") + text(3 * 1024 * 1024)
      + boundary(310_000, "2026-12-20T03:00:00.000Z") + text(10));
    expect(scanAutoCompactions(file)).toEqual({ count: 2, lastPreTokens: 310_000, lastAt: "2026-12-20T03:00:00.000Z", complete: true });
  });

  test("a long transcript is caught up over several bounded reads", () => {
    const file = transcript();
    fs.writeFileSync(file, text(2 * 1024 * 1024) + boundary(360_000, "2026-12-20T04:00:00.000Z") + text(2 * 1024 * 1024)
      + boundary(361_000, "2026-12-20T05:00:00.000Z"));
    const budget = 1024 * 1024;
    const seen: number[] = [];
    let scan = scanAutoCompactions(file, budget);
    for (let reads = 1; scan && !scan.complete; reads++) {
      seen.push(scan.count);
      expect(reads).toBeLessThan(10);
      scan = scanAutoCompactions(file, budget);
    }
    expect(seen[0]).toBe(0);
    expect(scan).toEqual({ count: 2, lastPreTokens: 361_000, lastAt: "2026-12-20T05:00:00.000Z", complete: true });
  });

  test("a replaced file is scanned afresh, and a missing one reads as unknown", () => {
    const file = transcript();
    fs.writeFileSync(file, boundary(360_000, "2026-12-20T04:00:00.000Z") + boundary(361_000, "2026-12-20T05:00:00.000Z"));
    expect(scanAutoCompactions(file)?.count).toBe(2);
    const replacement = `${file}.new`;
    fs.writeFileSync(replacement, text(10));
    fs.renameSync(replacement, file);
    expect(scanAutoCompactions(file)).toEqual({ count: 0, lastPreTokens: null, lastAt: null, complete: true });
    expect(scanAutoCompactions(path.join(path.dirname(file), "absent.jsonl"))).toBeNull();
  });

  test("a malformed boundary-looking row is ignored", () => {
    const file = transcript();
    fs.writeFileSync(file, `{"subtype":"compact_boundary", broken\n` + JSON.stringify({ type: "user", message: { content: "\"compact_boundary\"" } }) + "\n");
    expect(scanAutoCompactions(file)).toMatchObject({ count: 0, complete: true });
  });
});

describe("newest compaction of either engine", () => {
  const codexEvent = (at: string) => JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "item_completed", item: { type: "ContextCompaction" } } }) + "\n";
  const codexHistory = (at: string, bytes: number, ordinal = true) => JSON.stringify({ timestamp: at, ...(ordinal ? { ordinal: 9 } : {}), type: "compacted",
    payload: { message: "", replacement_history: ["x".repeat(bytes)] } }) + "\n";

  test("no compaction has no mark, and text that names one is not one", () => {
    const file = transcript();
    fs.writeFileSync(file, text(20) + JSON.stringify({ type: "user", timestamp: "2026-12-20T00:00:00.000Z", message: { role: "user", content: '{"type":"system","subtype":"compact_boundary"}' } }) + "\n");
    expect(newestCompaction(file)).toEqual({ mark: null, complete: true });
    expect(newestCompaction(path.join(path.dirname(file), "missing.jsonl"))).toBeNull();
  });

  test("a cold wake finds a recent boundary before finishing the prefix, without claiming an unverified absence", () => {
    const file = transcript(), empty = transcript();
    const prefix = text(8 * 1024).repeat(2048);
    fs.writeFileSync(file, prefix + boundary(300_000, "2026-12-20T03:00:00.000Z"));
    fs.writeFileSync(empty, prefix);
    expect(wakeCompactionMark(empty)).toBeNull();
    expect(wakeCompactionMark(file)).toBe("2026-12-20T03:00:00.000Z");
    fs.appendFileSync(file, boundary(240_000, "2026-12-20T03:00:04.000Z"));
    for (let i = 0; i < 6; i++) {
      expect(wakeCompactionMark(file)).toBe("2026-12-20T03:00:04.000Z");
      wakeCompactionMark(empty);
    }
    expect(wakeCompactionMark(empty)).toBe(NO_COMPACTION);
  });

  test("the marker can cross a chunk boundary and the last line can still be incomplete", () => {
    const file = transcript();
    const stamp = "2026-12-20T03:00:00.000Z";
    const marker = boundary(200_000, stamp);
    const at = marker.indexOf("compact_boundary") + 4;
    const lead = text(2);
    const padding = 1024 * 1024 - at - Buffer.byteLength(lead);
    fs.writeFileSync(file, " ".repeat(padding) + lead + marker.slice(0, at));
    expect(newestCompaction(file)?.mark).toBeNull();
    fs.appendFileSync(file, marker.slice(at));
    expect(wakeCompactionMark(file)).toBe(stamp);
    expect(scanAutoCompactions(file)).toMatchObject({ count: 1, lastAt: stamp });
  });

  test("the mark moves with every compaction of either engine and with nothing else", () => {
    const file = transcript();
    fs.writeFileSync(file, text(100));
    let mark = newestCompaction(file)!.mark;
    const append = (row: string, moves: boolean) => {
      fs.appendFileSync(file, row);
      const next = newestCompaction(file)!.mark;
      expect(next !== mark).toBe(moves);
      mark = next;
    };
    append(boundary(200_000, "2026-12-18T20:00:00.000Z", "manual"), true);
    append(boundary(367_000, "2026-12-19T20:00:00.000Z"), true);
    append(JSON.stringify({ type: "user", message: { role: "user", content: "Compact the list, compact_boundary" } }) + "\n", false);
    append(JSON.stringify({ type: "event_msg", payload: { type: "context_compacted" } }) + "\n", true);
    append(text(10), false);
  });

  test("Claude's manual and automatic compactions both move the mark", () => {
    const file = transcript();
    fs.writeFileSync(file, text(20) + boundary(300_000, "2026-12-20T01:00:00.000Z"));
    expect(newestCompaction(file)?.mark).toBe("2026-12-20T01:00:00.000Z");
    expect(newestCompaction(file)?.mark).toBe("2026-12-20T01:00:00.000Z");
    fs.appendFileSync(file, boundary(200_000, "2026-12-20T02:00:00.000Z", "manual"));
    expect(newestCompaction(file)?.mark).toBe("2026-12-20T02:00:00.000Z");
  });

  test("four seconds apart, two Claude boundaries and two Codex pairs each advance twice", () => {
    const t0 = "2026-12-20T03:00:00.000Z", t1 = "2026-12-20T03:00:04.000Z";
    const claude = transcript(), codex = transcript();
    fs.writeFileSync(claude, boundary(200_000, t0, "manual"));
    fs.writeFileSync(codex, codexHistory(t0, 128) + codexEvent("2026-12-20T03:00:00.012Z"));
    for (const file of [claude, codex]) expect(newestCompaction(file)?.mark).toBe(t0);
    fs.appendFileSync(claude, boundary(210_000, t1, "manual"));
    fs.appendFileSync(codex, codexHistory(t1, 128) + codexEvent("2026-12-20T03:00:04.015Z"));
    for (const file of [claude, codex]) expect(newestCompaction(file)?.mark).toBe(t1);
  });

  for (const ordinal of [true, false]) for (const bytes of [10, 2 * 1024 * 1024]) {
    test(`Codex's two rows are one compaction, read together or apart (${bytes} bytes, ordinal ${ordinal})`, () => {
      const file = transcript();
      fs.writeFileSync(file, text(20) + codexHistory("2026-12-20T03:00:00.000Z", bytes, ordinal));
      expect(newestCompaction(file)?.mark).toBe("2026-12-20T03:00:00.000Z");
      fs.appendFileSync(file, codexEvent("2026-12-20T03:00:00.035Z") + text(20));
      expect(newestCompaction(file)?.mark).toBe("2026-12-20T03:00:00.000Z");
      fs.appendFileSync(file, codexHistory("2026-12-20T04:00:00.000Z", bytes, ordinal) + codexEvent("2026-12-20T04:00:00.035Z"));
      expect(newestCompaction(file)?.mark).toBe("2026-12-20T04:00:00.000Z");
    });
  }

  test("a long transcript says it is still being read, and a row being written holds nothing back", () => {
    const file = transcript();
    fs.writeFileSync(file, text(3 * 1024 * 1024) + boundary(300_000, "2026-12-20T05:00:00.000Z") + '{"type":"user"');
    expect(newestCompaction(file, 1024 * 1024)).toEqual({ mark: null, complete: false });
    for (let reads = 0; reads < 6; reads++) newestCompaction(file, 1024 * 1024);
    expect(newestCompaction(file)).toEqual({ mark: "2026-12-20T05:00:00.000Z", complete: true });
  });
});
