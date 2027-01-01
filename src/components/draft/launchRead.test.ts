import { expect, jest, test } from "bun:test";

import { startLaunchRead } from "./launchRead";

test("a hung account read yields to one queued refresh at the deadline and cannot overwrite it", async () => {
  jest.useFakeTimers();
  const first = Promise.withResolvers<string>();
  const next = Promise.withResolvers<string>();
  const signals: AbortSignal[] = [];
  const answers: (string | undefined)[] = [];
  const reader = startLaunchRead(signal => {
    signals.push(signal);
    return signals.length === 1 ? first.promise : next.promise;
  }, value => answers.push(value));
  try {
    reader.refresh();
    reader.refresh();
    jest.advanceTimersByTime(9999);
    expect(signals).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals).toHaveLength(2);
    next.resolve("current");
    await next.promise;
    first.resolve("late");
    await first.promise;
    expect(answers).toEqual([undefined, "current"]);
  } finally {
    reader.stop();
    jest.useRealTimers();
  }
});

test("leaving a project discards its pending answer and queued refresh", async () => {
  const pending = Promise.withResolvers<string>();
  let reads = 0;
  const answers: (string | undefined)[] = [];
  const reader = startLaunchRead(() => {
    reads++;
    return pending.promise;
  }, value => answers.push(value));
  reader.refresh();
  reader.stop();
  pending.resolve("previous");
  await pending.promise;
  expect(reads).toBe(1);
  expect(answers).toEqual([]);
});
