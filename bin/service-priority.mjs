import { readFile } from "node:fs/promises";
import path from "node:path";
import { SERVICE_NAME } from "./service-manager.mjs";

export const SERVICE_SLICE = "delegatus.slice";
export const AGENT_SLICE = "delegatus-agents.slice";
export const VIEWER_WEIGHT = 1000;
export const AGENT_WEIGHT = 20;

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
export async function effectiveWeights(directory) {
  const read = (file) => readFile(path.join(directory, file), "utf8").catch(() => "");
  const [cpu, io] = await Promise.all([read("cpu.weight"), read("io.weight")]);
  return { cpu: weight(cpu.trim()), io: weight(/^default\s+(\d+)$/m.exec(io)?.[1]) };
}
