import { readFile } from "node:fs/promises";
import path from "node:path";
import { SERVICE_NAME } from "./service-manager.mjs";

export const SERVICE_SLICE = "delegatus.slice";
export const AGENT_SLICE = "delegatus-agents.slice";
export const VIEWER_WEIGHT = 1000;
export const AGENT_WEIGHT = 20;

/** systemd's v255 mapping from io.weight (1..10000) to io.bfq.weight (1..1000). */
export function bfqWeight(ioWeight) {
  if (!Number.isInteger(ioWeight) || ioWeight < 1 || ioWeight > 10_000) return null;
  return ioWeight <= 100
    ? 100 - Math.floor((100 - ioWeight) * 99 / 99)
    : 100 + Math.floor((ioWeight - 100) * 900 / 9_900);
}

/** @param {string} memberships procfs cgroup membership */
export function viewerCgroup(memberships) {
  const membership = memberships.split("\n").find(line => line.startsWith("0::/"))?.slice(3);
  if (!membership || path.posix.normalize(membership) !== membership) return null;
  const units = membership.split("/");
  const index = units.indexOf(SERVICE_NAME, 4);
  const uid = /^user-(\d+)\.slice$/.exec(units[2])?.[1];
  if (index < 0 || !uid || units[1] !== "user.slice" || units[3] !== `user@${uid}.service`) return null;
  return {
    viewer: units.slice(1, index + 1).join("/"),
    agents: [...units.slice(1, 4), SERVICE_SLICE, AGENT_SLICE].join("/"),
    siblings: units[index - 1] === SERVICE_SLICE,
  };
}

/** @param {string | undefined} value */
function weight(value) {
  return value && /^(?:[1-9]\d{0,3}|10000)$/.test(value) ? Number(value) : null;
}

/** @param {string} directory */
export async function effectiveWeights(directory, expectedIOWeight) {
  const read = (file) => readFile(path.join(directory, file), "utf8").catch(() => "");
  const [cpu, io, bfq] = await Promise.all([read("cpu.weight"), read("io.weight"), read("io.bfq.weight")]);
  const ordinary = /^default\s+(\d+)$/m.exec(io)?.[1];
  const mapped = /^default\s+(\d+)$/m.exec(bfq)?.[1];
  const ioWeight = ordinary !== undefined
    ? weight(ordinary)
    : mapped !== undefined && expectedIOWeight !== undefined && bfqWeight(expectedIOWeight) === Number(mapped)
      ? expectedIOWeight
      : weight(mapped);
  return { cpu: weight(cpu.trim()), io: ioWeight };
}
