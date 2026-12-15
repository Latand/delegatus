import { createHash } from "node:crypto";
import fs from "node:fs";
import { systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";

const marker = Buffer.from("LLV_SPAWN_CAPABILITY=");

function vanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

/** Only the launch-setup census uses this to exclude a process from the
 * launch's descendants. SSH sessions can run heavy work and remain subject
 * to all heavy-work, admission and thermal checks. Stop at the first
 * root-owned ancestor. Losing a parent cannot prove the original process
 * exited, so even ENOENT on that separate lookup fails closed. */
async function sshLoginSession(pid: string, uid: number, status: string): Promise<boolean> {
  const group = await fs.promises.readFile(`/proc/${pid}/cgroup`, "utf8");
  const session = /^0::\/user\.slice\/user-(\d+)\.slice\/session-\d+\.scope\n?$/.exec(group);
  if (session?.[1] !== String(uid)) return false;
  for (let hop = 0; hop < 32; hop++) {
    const parent = Number(/^PPid:[ \t]+(\d+)$/m.exec(status)?.[1]);
    if (!Number.isSafeInteger(parent) || parent <= 1) return false;
    status = await fs.promises.readFile(`/proc/${parent}/status`, "utf8").catch(() => "");
    const owner = /^Uid:[ \t]+(\d+)\s/m.exec(status);
    if (!owner) return false;
    if (owner[1] === "0") return /^Name:[ \t]+sshd(?:-session)?$/m.test(status);
  }
  return false;
}

/** Before native setup, structuredSpawn rotates the receipt's digest and
 * passes its marker to the child. Unlike a PPID, it survives reparenting.
 * Inspect the launch user's processes once per page, outside the writer.
 * A vanished process has exited. Any gap in coverage of a potentially
 * live process leaves the census incomplete. */
export async function setupMarkerCensus(launches: { digest: string; roots: ProcessIdentity[] }[], deadline: number) {
  const targets = new Set(launches.map(launch => launch.digest));
  const found = new Set<string>();
  const incomplete = { complete: false, found, absent: new Set<string>() };
  if (!targets.size || process.platform !== "linux" || !process.getuid) return incomplete;
  const uid = process.getuid();
  // The waiter is recorded before exec. Older processes (including protected
  // desktop services) cannot be descendants. Unknown start times widen the scan.
  const boot = systemBootEpoch();
  let earliest = launches.some(launch => !launch.roots.length) ? 0 : Infinity;
  for (const { roots } of launches) for (const root of roots) {
    const ticks = root.bootEpoch === boot && root.startIdentity?.startsWith(`${root.pid}:`)
      ? Number(root.startIdentity.split(":")[1]) : 0;
    earliest = Math.min(earliest, Number.isSafeInteger(ticks) && ticks > 0 ? ticks : 0);
  }
  try {
    const pids = (await fs.promises.readdir("/proc")).filter(name => /^[1-9]\d*$/.test(name)).reverse();
    if (!pids.includes(String(process.pid))) return incomplete;
    const inspect = async (pid: string) => {
      if (earliest > 0) {
        const stat = await fs.promises.readFile(`/proc/${pid}/stat`, "utf8");
        const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[19]);
        if (Number.isSafeInteger(ticks) && ticks > 0 && ticks < earliest) return true;
      }
      const status = await fs.promises.readFile(`/proc/${pid}/status`, "utf8");
      const owner = /^Uid:\s+(\d+)\s/m.exec(status);
      if (!owner) return false;
      if (Number(owner[1]) !== uid) return true;
      let env: Buffer;
      try { env = await fs.promises.readFile(`/proc/${pid}/environ`); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
        return sshLoginSession(pid, uid, status);
      }
      if (env.length && env.at(-1) !== 0) return false;
      // Hash only exact, NUL-delimited values. Never stringify or log the environment.
      for (let i = env.indexOf(marker); i !== -1; i = env.indexOf(marker, i + marker.length)) {
        if (i && env[i - 1] !== 0) continue;
        const start = i + marker.length;
        const value = env.subarray(start, env.indexOf(0, start));
        const digest = createHash("sha256").update(value).digest("hex");
        if (targets.has(digest)) found.add(digest);
      }
      return true;
    };
    let complete = true;
    for (let i = 0; i < pids.length; i += 16) {
      if (Date.now() >= deadline) return incomplete;
      const results = await Promise.all(pids.slice(i, i + 16).map(pid => inspect(pid).catch(vanished)));
      if (!results.every(Boolean)) complete = false;
    }
    if (!complete || Date.now() >= deadline) return incomplete;
    for (const digest of found) targets.delete(digest);
    return { complete: true, found, absent: targets };
  } catch { return incomplete; }
}
