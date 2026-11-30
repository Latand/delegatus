import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { taskExecutorLaunch } from "./taskExecutor";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-task-launch-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function tree(name: string, files: string[]): string {
  const dir = path.join(root, name);
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "");
  }
  return dir;
}

const SOURCE = "src/lib/mcpTask.worker.ts";
const BUNDLE = ".next/server/mcp-task-worker.js";

test("a checkout runs the worker from source even beside a built bundle", () => {
  const dir = tree("checkout", [SOURCE, "src/lib/mcp/taskExecutor.ts", BUNDLE]);
  expect(taskExecutorLaunch(dir).workerPath).toBe(path.join(dir, SOURCE));
});

test("the packaged standalone tree runs the bundle, though tracing copied the worker source without its modules", () => {
  /* What the packed dist/standalone holds: the worker source and tests, no bundled-module sources. */
  const dir = tree("standalone", [SOURCE, "src/lib/mcp/callerIdentification.test.ts", BUNDLE]);
  expect(taskExecutorLaunch(dir).workerPath).toBe(path.join(dir, BUNDLE));
});

test("with no bundle the source runs, and with neither the bundle path is named", () => {
  const dev = tree("dev", [SOURCE]);
  expect(taskExecutorLaunch(dev).workerPath).toBe(path.join(dev, SOURCE));
  const empty = tree("empty", []);
  expect(taskExecutorLaunch(empty).workerPath).toBe(path.join(empty, BUNDLE));
});
