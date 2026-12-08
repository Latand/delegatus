import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function cpuWaitRoots(env: NodeJS.ProcessEnv): string[] {
  return JSON.parse(env.LLV_CPU_WAIT_ROOTS ?? "[]") as string[];
}

const REPLACE_RETRIES = 100;
const REPLACE_RETRY_MS = 5;
/** Atomically replaces a ledger record. Windows refuses to rename over a file
 * another handle holds open and answers EPERM or EBUSY for as long as the
 * handle lives; the ledger's own readers open every record while they total
 * it, so a heartbeat can land on one for a few milliseconds. The previous
 * record stays whole while the rename is retried, and a handle held past the
 * bound is a fault that surfaces as before. Other platforms never retry. */
function replaceRecord(temporary: string, record: string) {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(temporary, record); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= REPLACE_RETRIES || (code !== "EPERM" && code !== "EBUSY")) throw error;
      // eslint-disable-next-line no-restricted-syntax -- Gate and check-broker processes only, on Windows, for the few milliseconds a ledger reader holds the record; the serving loops never write this ledger.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REPLACE_RETRY_MS);
    }
  }
}

/** Heartbeats end stale intervals even if a waiting process is hard-killed. */
export function reportCpuWait(env = process.env) {
  const requiredRoots = cpuWaitRoots(env);
  const directories = [...new Set([...requiredRoots, ...(env.LLV_RECORDED_CHECK_WAIT_ROOT ? [env.LLV_RECORDED_CHECK_WAIT_ROOT] : [])])];
  const files = directories.map(dir => path.join(dir, `${randomUUID()}.json`));
  const start = Date.now();
  const write = (end: number, closed = false) => {
    for (const file of files) {
      try { fs.writeFileSync(`${file}.next`, JSON.stringify({ start, end, closed }), { mode: 0o600 }); replaceRecord(`${file}.next`, file); }
      catch (error) {
        const optionalAccounting = path.dirname(file) === env.LLV_RECORDED_CHECK_WAIT_ROOT && !requiredRoots.includes(path.dirname(file));
        if (!optionalAccounting && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  };
  write(start);
  const timer = setInterval(() => write(Date.now()), 25);
  return () => { clearInterval(timer); write(Date.now(), true); };
}
