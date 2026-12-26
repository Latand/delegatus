import path from "node:path";
import { expect } from "./engine.fixture";
import type { Pipeline } from "./types";
import { fixtureCommand } from "@/lib/testing/fixtureCommand";

// Every observation starts a new interpreter against the writer's real store.
export async function restartedTick(now: string, mode = "spawn", repo?: string, pipelineId?: string) {
  const { code, stdout, stderr } = await fixtureCommand(
    ["test", "--timeout=60000", path.join(import.meta.dir, "engine.mechanicalRecovery.test.ts"), "-t", "restart observation"],
    { ...process.env, MECHANICAL_STATE: process.env.LLV_STATE_DIR, MECHANICAL_NOW: now,
      MECHANICAL_MODE: mode, MECHANICAL_REPO: repo, MECHANICAL_PIPELINE_ID: pipelineId }, 75_000);
  expect(code, stderr).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as { lane: Pipeline; spawns: unknown[]; publicationOrder?: string[] };
}
