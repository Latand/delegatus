import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Restart the real module owner: both the budget and warning limiter are global.
test("archive residency, byte caps and warning rate survive compiled readers and reset on restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "archive-cache-"));
  try {
    const built = await Bun.build({ entrypoints: [path.join(import.meta.dir, "collectionReadCache.ts")],
      target: "bun", outdir: root, naming: "cache-a.mjs" });
    expect(built.success).toBe(true);
    fs.copyFileSync(path.join(root, "cache-a.mjs"), path.join(root, "cache-b.mjs"));
    const script = `
      const a = await import(process.env.CACHE_MODULE_A);
      const b = await import(process.env.CACHE_MODULE_B);
      const { cacheSizes } = await import(${JSON.stringify(new URL("../cacheTelemetry.ts", import.meta.url).href)});
      const size = name => cacheSizes().caches.find(row => row.owner === "state/collectionReadCache" && row.name === name);
      if (size("hot").count || size("archive").count) throw Error("telemetry survived restart");
      const key = (name, generation = 1) => JSON.stringify(["fixture.sqlite", generation, name, 1, "fixture"]);
      const put = (name, mib, archive = false) => {
        const slot = a.collectionReadCache(key(name), archive);
        a.rememberCollectionReadCache(slot, { name }, mib * 1024 * 1024);
        return slot;
      };
      let now = 1000; Date.now = () => now;
      const archiveCapMiB = 1024;
      const archiveWorkingSetMiB = archiveCapMiB / 2 + 10;
      const tasks = put("tasks", 128);
      const pipelines = put("pipelines", 144);
      if (!tasks.value || !pipelines.value) throw Error("hot lists evicted each other at 272 MiB");
      const archive = put("pipelines_archive", archiveWorkingSetMiB, true);
      if (size("hot").bytes !== 272 * 1024 * 1024 || size("archive").bytes !== archiveWorkingSetMiB * 1024 * 1024) throw Error("initial counters differ");
      if (!archive.value) throw Error("measured archive evicted");
      if (b.collectionReadCache(key("pipelines_archive"), true) !== archive) throw Error("duplicate owner");
      const other = put("other", 240); // exact 512 MiB hot cap
      if (size("hot").bytes !== 512 * 1024 * 1024 || !archive.value) throw Error("exact hot cap refused");
      b.collectionReadCache(key("tasks")); // Make the pipeline list least recently used.
      const extra = put("extra", 1);
      if (pipelines.value !== null || !tasks.value || !other.value || !extra.value || !archive.value) throw Error("wrong slot evicted");
      if (size("hot").bytes !== 369 * 1024 * 1024) throw Error("eviction counter differs");
      put("pipelines_archive", archiveCapMiB, true); // exact archive cap
      if (!archive.value) throw Error("exact archive cap refused");
      if (size("archive").bytes !== archiveCapMiB * 1024 * 1024 || size("archive").count !== 1) throw Error("exact cap counter differs");
      put("pipelines_archive", archiveCapMiB + 1, true);
      if (size("archive").bytes !== 0 || size("archive").count !== 0) throw Error("oversize counter retained");
      if (archive.value !== null) throw Error("oversized archive retained");
      now += 60_000;
      put("pipelines_archive", archiveCapMiB + 1, true);
      const replacement = b.collectionReadCache(key("pipelines_archive", 2), true);
      b.rememberCollectionReadCache(replacement, {}, archiveWorkingSetMiB * 1024 * 1024);
      if (archive.value !== null || !replacement.value) throw Error("old archive generation retained");
      for (let n = 0; n < 10; n++) put("scope-" + n, 1);
      if (!replacement.value) throw Error("slot pressure evicted archive");
      console.log("cache bounds passed");
    `;
    for (let restart = 0; restart < 2; restart++) {
      const run = path.join(root, String(restart));
      for (const directory of ["home", "xdg", "tmp", "state"]) fs.mkdirSync(path.join(run, directory), { recursive: true });
      const child = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, HOME: path.join(run, "home"), XDG_CONFIG_HOME: path.join(run, "xdg"),
          TMPDIR: path.join(run, "tmp"), LLV_STATE_DIR: path.join(run, "state"),
          CACHE_MODULE_A: pathToFileURL(path.join(root, "cache-a.mjs")).href,
          CACHE_MODULE_B: pathToFileURL(path.join(root, "cache-b.mjs")).href },
        stdout: "pipe", stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (exit !== 0) throw new Error(stderr);
      expect({ exit, stdout }).toEqual({ exit: 0, stdout: "cache bounds passed\n" });
      const lines = stderr.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('"collection":"pipelines"');
      expect(lines[1]).toContain('"collection":"pipelines_archive"');
      expect(stderr).not.toContain("fixture.sqlite");
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
