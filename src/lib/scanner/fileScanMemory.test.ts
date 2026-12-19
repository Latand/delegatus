import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FILE_SCAN_RSS_CAP_BYTES } from "@/lib/maintenance/limits";
import type { FileCatalogScan } from "./index";

const worker = path.resolve(import.meta.dir, "../fileScanner.worker.ts");

// Hard links give the worker many distinct transcript paths and a reproducible
// amount of parsing work without writing hundreds of MiB to the test volume.
function inventory(root: string, count: number) {
  const sessions = path.join(root, "codex", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const rows = [
    { type: "session_meta", payload: { cwd: root } },
    { type: "event_msg", payload: { type: "user_message", message: "Notebook " + "x".repeat(48 * 1024) } },
  ];
  const content = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  for (let i = 0; i < count; i++) {
    // Stay below the per-file hard link limit on Windows.
    const seed = path.join(root, `seed-${Math.floor(i / 512)}`);
    if (i % 512 === 0) {
      fs.writeFileSync(seed, content);
      fs.utimesSync(seed, 1_700_000_000, 1_700_000_000);
    }
    fs.linkSync(seed, path.join(sessions, `session-${i}.jsonl`));
  }
}

async function scan(root: string, resource: boolean) {
  const sandbox = fs.mkdtempSync(path.join(root, "run-"));
  const stats = path.join(sandbox, "stats.json");
  const tmp = path.join(sandbox, "tmp");
  const home = path.join(sandbox, "home");
  fs.mkdirSync(tmp);
  fs.mkdirSync(home);
  const started = performance.now();
  const child = Bun.spawn([process.execPath, "-e", `
    import fs from "node:fs";
    import { cacheSizes } from ${JSON.stringify(path.resolve(import.meta.dir, "../cacheTelemetry.ts"))};
    process.on("exit", () => {
      const titles = cacheSizes().caches.find(row => row.name === "title-v5");
      fs.writeFileSync(${JSON.stringify(stats)}, JSON.stringify({
        peakKiB: process.resourceUsage().maxRSS, retainedTitles: titles?.count,
      }));
    });
    await import(${JSON.stringify(worker)});
  `], {
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: path.join(home, "config"),
      LLV_STATE_DIR: path.join(sandbox, "state"), LLV_CODEX_HOME: path.join(root, "codex"),
      LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_SCHEME_CARDS_PER_PROJECT: "80",
    },
    stdin: Buffer.from(JSON.stringify({ type: "scan", resource, options: { persist: false, persistIndex: true } })),
    stdout: "pipe", stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 45_000);
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    const elapsedMs = Math.round(performance.now() - started);
    expect(exit, stderr).toBe(0);
    const frames = stdout.trim().split("\n").map(line => JSON.parse(line) as { type: string; snapshot: FileCatalogScan });
    const { peakKiB, retainedTitles } = JSON.parse(fs.readFileSync(stats, "utf8"));
    return { frames, peakKiB, retainedTitles, elapsedMs };
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}

test("a cold worker keeps the full catalog below the memory cap on a large inventory", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scan-large-"));
  const count = 4096;
  try {
    inventory(root, count);
    for (let run = 1; run <= 2; run++) {
      const { frames, peakKiB, retainedTitles, elapsedMs } = await scan(root, false);
      console.info(JSON.stringify({ run, count, peakKiB, retainedTitles, elapsedMs }));
      const final = frames.at(-1)!;
      expect(final.type).toBe("complete");
      expect(final.snapshot.complete).toBe(true);
      expect(final.snapshot.conversationCatalog).toHaveLength(count);
      expect(final.snapshot.files).toHaveLength(80);
      expect(final.snapshot.files.every(entry => entry.title.startsWith("Notebook ") && entry.title.length === 120)).toBe(true);
      expect(peakKiB).toBeGreaterThan(0);
      expect(peakKiB * 1024).toBeLessThan(FILE_SCAN_RSS_CAP_BYTES);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 100_000);

test("only subscribed scans materialize a resource frame and neither retains first prompts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scan-frames-"));
  try {
    inventory(root, 101);
    for (const resource of [false, true]) {
      const { frames, retainedTitles } = await scan(root, resource);
      expect(frames.map(frame => frame.type)).toEqual(resource ? ["resource", "complete"] : ["complete"]);
      if (resource) expect(frames[0]!.snapshot.files).toHaveLength(101);
      expect(frames.at(-1)!.snapshot.conversationCatalog).toHaveLength(101);
      expect(retainedTitles).toBe(0);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 100_000);
