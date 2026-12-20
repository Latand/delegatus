import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { statePath } from "./configDir";
import { withFileTransactionAsync } from "./state/fileTransaction";
import { writeJsonDurably } from "./state/durableJson";
import { assertRetentionTestPath, retentionUnderTest } from "./retentionTestSafety";

const exec = promisify(execFile);
const DAY_MS = 86_400_000;
/** Package-manager caches shared by every lane. Each command is the tool's
 * own unused-entry cleanup, which takes the tool's cache lock, so an install
 * running beside it keeps what it reads. The bun cache has no such command
 * and is left alone. */
export const TOOL_CACHE_PRUNE_COMMANDS = [
  ["uv", ["cache", "prune"]],
] as const;

export type ToolCacheRetention = { attemptedAt?: number; state: string; commands: number; errors: number; missing?: number };

/** Once a day, recorded before the first command, like Docker retention:
 * a restart cannot turn the maintenance beat into repeated prunes. A tool
 * that is not installed counts as missing, not as an error. */
export async function pruneToolCaches(options: {
  file?: string; now?: () => number; mode?: "on" | "dry-run"; deadline?: number;
  run?: (command: string, args: readonly string[], timeout: number) => Promise<void>;
} = {}): Promise<ToolCacheRetention> {
  if (retentionUnderTest() && options.mode !== "dry-run" && !options.run)
    throw new Error("retention test refused the real tool cache runner; inject a fixture runner");
  const file = options.file ?? statePath("tool-cache-retention.json"), now = options.now ?? Date.now;
  assertRetentionTestPath(file);
  return withFileTransactionAsync(file, "daily tool cache retention", async () => {
    assertRetentionTestPath(file);
    if (options.mode === "dry-run") return { state: "dry-run", commands: 0, errors: 0 };
    let prior: { attemptedAt: number } | undefined;
    try {
      prior = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Number.isFinite(prior?.attemptedAt)) throw new Error("invalid tool cache retention checkpoint");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (prior && now() < prior.attemptedAt + DAY_MS) return { state: "waiting", commands: 0, errors: 0 };
    const deadline = options.deadline ?? now() + 60_000;
    if (deadline - now() < 1000) return { state: "deferred", commands: 0, errors: 0 };
    const report: ToolCacheRetention = { attemptedAt: now(), state: "running", commands: 0, errors: 0, missing: 0 };
    writeJsonDurably(file, report);
    for (const [command, args] of TOOL_CACHE_PRUNE_COMMANDS) {
      try {
        const timeout = Math.min(60_000, deadline - now());
        if (timeout <= 0) throw new Error("tool cache retention deadline");
        report.commands++;
        if (options.run) await options.run(command, args, timeout);
        else await exec(command, [...args], { timeout, maxBuffer: 65536, encoding: "utf8" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") report.missing!++;
        else report.errors++;
      }
    }
    report.state = report.errors ? "prune-failed" : "complete";
    assertRetentionTestPath(file);
    writeJsonDurably(file, report);
    return report;
  });
}
