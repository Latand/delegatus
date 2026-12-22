import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { generateClaudeTranscript, generateCodexRollout } from "../../../../scripts/conversation-messages-fixture";
import { createFeedSession } from "../parse";
import { createItemsSession, markBlocks } from "./index";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-items-performance-"));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

/** The lines a pane keeps (`TAIL_CACHE_LINES` in `useLogTail`). */
const WINDOW = 6_000;
/** Room for the noise of a shared machine; the two read the same lines. */
const NOISE = 1.5;

const cpuMs = (run: () => void): number => {
  const start = process.cpuUsage();
  run();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1_000;
};

test.each([["codex", generateCodexRollout], ["claude", generateClaudeTranscript]] as const)(
  "a 100 MB %s transcript opens as items no slower than as the feed, and an append leaves earlier items alone",
  (engine, generate) => {
    const file = path.join(directory, `${engine}.jsonl`);
    generate(file, 100 * 1024 * 1024, 1311);
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-WINDOW);
    fs.rmSync(file);
    const cfg = { engine, fmt: engine, showSvc: false, lineFilter: "" };
    const feed = () => { createFeedSession(cfg).feed(lines, 0, true); };
    const items = () => { markBlocks(createItemsSession(cfg).read(lines, 0, { running: true }).items, true); };
    feed();
    items();
    const best = { feed: Infinity, items: Infinity };
    for (let round = 0; round < 3; round += 1) {
      best.feed = Math.min(best.feed, cpuMs(feed));
      best.items = Math.min(best.items, cpuMs(items));
    }
    expect(best.items).toBeLessThan(best.feed * NOISE);

    const session = createItemsSession(cfg);
    const before = session.read(lines.slice(0, -1), 0, { running: true }).items;
    const after = session.read(lines, 0, { running: true }).items;
    expect(before.length).toBeGreaterThan(500);
    /* The last rows can still change: a result arrives, a script gives way. */
    const settled = before.slice(0, -20);
    expect(settled.every((item, index) => item === after[index])).toBe(true);
  },
  120_000,
);
