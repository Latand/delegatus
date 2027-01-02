import { afterEach } from "bun:test";
import { spawn } from "node:child_process";
import { ownFixtureTree, stopFixtureTree } from "./fixtureProcess";

// A Bun test timeout can run afterEach while the test is still awaiting a
// subprocess. Retain the same stop and pipe-close barrier on both paths.
const pending = new Set<() => Promise<void>>();
afterEach(async () => {
  const results = await Promise.allSettled([...pending].map(stop => stop()));
  const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (errors.length) throw new AggregateError(errors, "fixture command cleanup failed");
}, 10_000);

export async function fixtureCommand(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number,
  onOutput?: (stdout: string, send: (message: string) => void, reset: (ms: number) => void) => void) {
  const child = ownFixtureTree(spawn(process.execPath, args, { env, stdio: "pipe" }));
  let stdout = "", stderr = "", failure: Error | undefined;
  const closed = new Promise<number | null>(resolve => {
    child.once("error", error => { failure = error; });
    child.once("close", resolve);
  });
  let stopping = false;
  const stop = async () => {
    stopping = true;
    await stopFixtureTree(child);
    await closed;
  };
  pending.add(stop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    const reset = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => reject(new Error(`fixture command timed out: ${stderr}`)), ms);
    };
    reset(timeoutMs);
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.stdout.setEncoding("utf8").on("data", chunk => {
      stdout += chunk;
      if (!stopping) onOutput?.(stdout, message => child.stdin.end(message), reset);
    });
    child.stdin.on("error", reject);
    if (!onOutput) child.stdin.end();
  });
  try {
    const code = await Promise.race([closed, deadline]);
    if (failure) throw failure;
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    try { await stop(); } finally { pending.delete(stop); }
  }
}
