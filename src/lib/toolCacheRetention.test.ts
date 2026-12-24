import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pruneToolCaches, TOOL_CACHE_PRUNE_COMMANDS } from "./toolCacheRetention";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() { const root = fs.mkdtempSync(path.join(os.tmpdir(), "tool-cache-retention-")); roots.push(root); return path.join(root, "daily.json"); }

test("one day runs each tool's own prune once, recorded before the first command", async () => {
  const file = fixture(), calls: string[][] = []; let now = Date.UTC(2035, 0, 1);
  const options = { file, now: () => now, run: async (command: string, args: readonly string[]) => {
    // The attempt is durable before the command runs.
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ attemptedAt: now, state: "running" });
    calls.push([command, ...args]);
  } };
  expect(await pruneToolCaches(options)).toMatchObject({ state: "complete", commands: 1, errors: 0, missing: 0 });
  for (let i = 0; i < 10; i++) { now += 60_000; expect(await pruneToolCaches(options)).toMatchObject({ state: "waiting", commands: 0 }); }
  expect(calls).toEqual(TOOL_CACHE_PRUNE_COMMANDS.map(([command, args]) => [command, ...args]));
  now += 86_400_000; await pruneToolCaches(options); expect(calls).toHaveLength(2);
});

test("a tool that is not installed is missing, a failing prune is an error, and both wait until tomorrow", async () => {
  const absent = fixture(), now = Date.UTC(2035, 0, 1);
  const missing = Object.assign(new Error("spawn uv ENOENT"), { code: "ENOENT" });
  expect(await pruneToolCaches({ file: absent, now: () => now, run: async () => { throw missing; } }))
    .toMatchObject({ state: "complete", errors: 0, missing: 1 });
  const failing = fixture(); let calls = 0;
  const options = { file: failing, now: () => now, run: async () => { calls++; throw new Error("cache lock timed out"); } };
  expect(await pruneToolCaches(options)).toMatchObject({ state: "prune-failed", errors: 1 });
  expect(await pruneToolCaches(options)).toMatchObject({ state: "waiting", commands: 0 });
  expect(calls).toBe(1);
});

test("dry-run runs no command and writes no checkpoint; a corrupt checkpoint refuses", async () => {
  const file = fixture();
  expect(await pruneToolCaches({ file, mode: "dry-run", run: async () => { throw new Error("unexpected tool call"); } }))
    .toMatchObject({ state: "dry-run", commands: 0 });
  expect(fs.existsSync(file)).toBeFalse();
  fs.writeFileSync(file, "{}");
  await expect(pruneToolCaches({ file, run: async () => { throw new Error("unexpected tool call"); } })).rejects.toThrow("invalid tool cache retention checkpoint");
});

test("a short deadline defers without recording an attempt", async () => {
  const file = fixture(), now = Date.UTC(2035, 0, 1);
  expect(await pruneToolCaches({ file, now: () => now, deadline: now + 500, run: async () => { throw new Error("unexpected tool call"); } }))
    .toMatchObject({ state: "deferred", commands: 0 });
  expect(fs.existsSync(file)).toBeFalse();
});

test("a restarted process reads the same daily attempt", async () => {
  const file = fixture(), script = path.join(path.dirname(file), "run.ts"), calls = path.join(path.dirname(file), "calls");
  fs.writeFileSync(script, `import { pruneToolCaches } from ${JSON.stringify(path.join(import.meta.dir, "toolCacheRetention.ts"))};
    import fs from 'node:fs'; await pruneToolCaches({file:process.argv[2],now:()=>2051222400000,
      run:async (command,args)=>{ fs.appendFileSync(process.argv[3],JSON.stringify([command,...args])+'\\n'); }});`);
  for (let i = 0; i < 2; i++) {
    const child = Bun.spawn([process.execPath, script, file, calls], { stdout: "pipe", stderr: "pipe" });
    const error = await new Response(child.stderr).text(); expect(await child.exited, error).toBe(0);
  }
  expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
});

test("a default tool call under test fails before a command or checkpoint", async () => {
  const file = fixture();
  await expect(pruneToolCaches({ file, now: () => Date.UTC(2035, 0, 1) })).rejects.toThrow("refused the real tool cache runner");
  expect(fs.existsSync(file)).toBeFalse();
});
