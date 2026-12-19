import { expect, test } from "bun:test";
import os from "node:os";

import { systemLoad } from "./load";

test("reads the one-minute load average against the core count", () => {
  expect(systemLoad("linux", () => [5.8, 4.1, 3.2], () => 24)).toEqual({ loadAverage: 5.8, cpuCores: 24 });
  expect(systemLoad("darwin", () => [0, 0, 0], () => 8)).toEqual({ loadAverage: 0, cpuCores: 8 });
});

test("a host with no load average reports none rather than an idle machine", () => {
  expect(systemLoad("win32", () => [0, 0, 0], () => 8)).toBeNull();
});

test("an unreadable figure is dropped", () => {
  expect(systemLoad("linux", () => [Number.NaN, 0, 0], () => 8)).toBeNull();
  expect(systemLoad("linux", () => [-1, 0, 0], () => 8)).toBeNull();
  expect(systemLoad("linux", () => [], () => 8)).toBeNull();
  expect(systemLoad("linux", () => [1, 1, 1], () => 0)).toBeNull();
  expect(systemLoad("linux", () => [1, 1, 1], () => 2.5)).toBeNull();
});

test("the real host answers with a finite figure and a whole core count", () => {
  const load = systemLoad();
  if (process.platform === "win32") {
    expect(load).toBeNull();
    return;
  }
  expect(load).not.toBeNull();
  expect(Number.isFinite(load!.loadAverage)).toBe(true);
  expect(load!.cpuCores).toBeGreaterThanOrEqual(1);
});

test("the load is read against every logical CPU of the host, as the kernel run queue is", () => {
  if (process.platform !== "linux") return;
  expect(systemLoad()?.cpuCores).toBe(os.cpus().length);
});
