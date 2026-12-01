import { expect, test } from "bun:test";

import { processTreeUsage, watchProcessMemory } from "./processUsage";

const linux = process.platform === "linux";

/** A guardian-like parent whose child holds touched memory and spends CPU. */
async function tree(script: string) {
  const parent = Bun.spawn([process.execPath, "-e", `
    const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(script)}], { stdout: "inherit", stderr: "inherit" });
    await child.exited;
  `], { stdout: "pipe", stderr: "inherit" });
  const reader = parent.stdout.getReader();
  const ready = new TextDecoder().decode((await reader.read()).value);
  return { parent, ready, stop: async () => {
    // The child is this test's own: end it by the pid it reported, then the parent that waits on it.
    const child = Number(/ready (\d+)/.exec(ready)?.[1]);
    if (child > 0) process.kill(child, "SIGKILL");
    await parent.exited;
    reader.releaseLock();
  } };
}

test.skipIf(!linux)("a helper tree's memory and CPU time include its descendants, with or without the guardian", async () => {
  const held = await tree(`
    const held = Buffer.alloc(96 * 1024 ** 2, 1);
    const until = Date.now() + 300; while (Date.now() < until) {}
    console.log("ready " + process.pid, held.length);
    setInterval(() => held.length, 1000);
  `);
  try {
    expect(held.ready).toContain("ready");
    const all = (await processTreeUsage(held.parent.pid))!;
    const descendants = (await processTreeUsage(held.parent.pid, { descendantsOnly: true }))!;
    expect(descendants.rssBytes).toBeGreaterThan(96 * 1024 ** 2);
    expect(all.rssBytes).toBeGreaterThan(descendants.rssBytes);
    expect(all.processes).toBe(descendants.processes + 1);
    expect(descendants.cpuSeconds).toBeGreaterThan(0.2);
  } finally { await held.stop(); }
  expect(await processTreeUsage(held.parent.pid)).toBeNull();
});

test("the watch reports the first sample above the cap once and keeps the peak", async () => {
  const samples = [10, 30, null, 90, 200];
  const over: number[] = [];
  let calls = 0;
  const watch = watchProcessMemory(1, 80, bytes => over.push(bytes),
    { intervalMs: 5, sample: async () => { const index = calls++; return index < samples.length ? samples[index]! : 500; } });
  const deadline = Date.now() + 5_000;
  while (!over.length && Date.now() < deadline) await Bun.sleep(5);
  await Bun.sleep(40);
  watch.stop();
  expect(over).toEqual([90]);
  expect(watch.peak()).toBe(90);
  expect(calls).toBe(4);
});

test("a stopped watch ignores the sample in flight", async () => {
  let release!: (bytes: number) => void;
  const over: number[] = [];
  const watch = watchProcessMemory(1, 1, bytes => over.push(bytes), { intervalMs: 5, sample: () => new Promise(resolve => { release = resolve; }) });
  const deadline = Date.now() + 5_000;
  while (!release && Date.now() < deadline) await Bun.sleep(5);
  watch.stop();
  release(100);
  await Bun.sleep(20);
  expect(over).toEqual([]);
  expect(watch.peak()).toBeNull();
});
