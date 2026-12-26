/**
 * An install server lives no longer than the test runner that started it.
 * A runner stopped at its deadline never reaches afterEach, so the servers it
 * left would otherwise outlive it and fail the owned-process guardian.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { captureProcessIdentity } from "@/lib/processIdentity";
import { createLinkTestInstalls } from "./testInstalls";

const fixtures = createLinkTestInstalls();
const runners = new Set<ChildProcess>();
const inherited = process.env.LLV_FIXTURE_PARENT_IDENTITY;

afterEach(async () => {
  if (inherited === undefined) delete process.env.LLV_FIXTURE_PARENT_IDENTITY;
  else process.env.LLV_FIXTURE_PARENT_IDENTITY = inherited;
  await fixtures.stopAll();
  for (const runner of runners) {
    if (runner.exitCode === null && runner.signalCode === null) {
      await new Promise<void>(resolve => { runner.once("exit", () => resolve()); runner.kill("SIGKILL"); });
    }
  }
  runners.clear();
});
afterAll(fixtures.cleanup);

/** A process standing in for the test runner the server is bound to. */
async function standInRunner(): Promise<ChildProcess> {
  const runner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  runners.add(runner);
  await new Promise<void>((resolve, reject) => { runner.once("spawn", resolve); runner.once("error", reject); });
  return runner;
}

async function answers(url: string): Promise<boolean> {
  try {
    await (await fetch(`${url}/test/heap`, { signal: AbortSignal.timeout(2_000) })).arrayBuffer();
    return true;
  } catch { return false; }
}

/** A source directory other than this checkout, as a historical tree is. */
function foreignSource(): string {
  const source = path.join(fixtures.root, "foreign-source");
  if (fs.existsSync(source)) return source;
  fs.mkdirSync(source);
  for (const entry of ["src", "bin", "node_modules", "tsconfig.json", "package.json"]) {
    fs.symlinkSync(path.join(process.cwd(), entry), path.join(source, entry));
  }
  return source;
}

test.each(["this checkout", "another source directory"] as const)("a server started from %s answers while its runner lives and ends once that runner is killed", async (from) => {
  const runner = await standInRunner();
  process.env.LLV_FIXTURE_PARENT_IDENTITY = JSON.stringify(captureProcessIdentity(runner.pid!));
  const url = await fixtures.install(`bound-${from === "this checkout" ? "local" : "foreign"}`, {}, from === "this checkout" ? process.cwd() : foreignSource());

  // Several lifetime checks pass while the runner is alive.
  await Bun.sleep(500);
  expect(await answers(url)).toBe(true);

  await new Promise<void>(resolve => { runner.once("exit", () => resolve()); runner.kill("SIGKILL"); });
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline && await answers(url)) await Bun.sleep(50);
  expect(await answers(url)).toBe(false);
}, 30_000);

test("an old release starts only from oldReleases.txt, the list CI fetches", async () => {
  const refusal = "add the full id of 0123456789ab to src/lib/links/oldReleases.txt";
  expect(() => fixtures.oldSource("0123456789ab")).toThrow(refusal);
  for (const tree of ["source-0123456789ab", "source-merge-base-0123456789ab"]) {
    await expect(fixtures.install("unlisted", {}, path.join(fixtures.root, tree))).rejects.toThrow(refusal);
  }
  expect(fs.existsSync(path.join(fixtures.oldSource("7b5cc5fe"), "src/lib/links/testServer.ts"))).toBe(true);
});
