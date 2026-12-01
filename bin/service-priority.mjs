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
export function userServiceCgroup(memberships) {
  const membership = memberships.split("\n").find(line => line.startsWith("0::/"))?.slice(3);
  if (!membership || path.posix.normalize(membership) !== membership) return null;
  const units = membership.split("/");
  const index = units.findIndex((name, i) => i >= 4 && /^[\w:@.-]+\.service$/.test(name));
  const uid = /^user-(\d+)\.slice$/.exec(units[2])?.[1];
  if (index < 0 || !uid || units[1] !== "user.slice" || units[3] !== `user@${uid}.service`) return null;
  return {
    unit: units[index],
    viewer: units.slice(1, index + 1).join("/"),
    agents: [...units.slice(1, 4), SERVICE_SLICE, AGENT_SLICE].join("/"),
    siblings: index === 5 && units[4] === SERVICE_SLICE,
  };
}

/** @param {string} memberships @param {string} [unit] */
export function viewerCgroup(memberships, unit = SERVICE_NAME) {
  const group = userServiceCgroup(memberships);
  return group && group.unit === unit ? group : null;
}

/** @param {string | undefined} value */
function weight(value) {
  return value !== undefined && /^(?:[1-9]\d{0,3}|10000)$/.test(value) ? Number(value) : null;
}

/** @param {string} directory */
export async function readCgroupWeights(directory) {
  const read = (file) => readFile(path.join(directory, file), "utf8").catch(() => "");
  const [cpu, io, bfq] = await Promise.all([read("cpu.weight"), read("io.weight"), read("io.bfq.weight")]);
  const ordinary = /^default\s+(\d+)$/m.exec(io)?.[1];
  // Older BFQ kernels expose a single default weight without the label.
  const mapped = /^default\s+(\d+)$/m.exec(bfq)?.[1] ?? /^(\d+)$/.exec(bfq.trim())?.[1];
  return { cpu: weight(cpu.trim()), io: weight(ordinary), bfq: weight(mapped) };
}

/** Return weights in the units used by the systemd settings. BFQ quantizes
 * the configured weight, so a mismatch has no exact systemd equivalent.
 * @param {string} directory @param {number} expectedIOWeight */
export async function effectiveWeights(directory, expectedIOWeight) {
  const { cpu, io, bfq } = await readCgroupWeights(directory);
  return { cpu, io: io ?? (bfq === bfqWeight(expectedIOWeight) ? expectedIOWeight : null) };
}
