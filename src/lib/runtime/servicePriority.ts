import { readFile } from "node:fs/promises";
import path from "node:path";
import { AGENT_WEIGHT, VIEWER_WEIGHT, effectiveWeights, readCgroupWeights, viewerCgroup } from "../../../bin/service-priority.mjs";

import { SERVING_BLKIO_WEIGHT, SERVING_CPU_SHARES } from "../../runtime-host/containerPriority";

type ResourceWeights = Awaited<ReturnType<typeof effectiveWeights>>;

export interface ServicePriority {
  viewer: ResourceWeights;
  /** Docker exposes the serving container's weights in its own namespace. */
  agents: ResourceWeights | null;
  warning: boolean;
}

function containerGroup(memberships: string, controller: string) {
  for (const line of memberships.split("\n")) {
    const match = /^\d+:([^:]*):(\/.*)$/.exec(line);
    if (!match) continue;
    const [, controllers, group] = match;
    if (group && controllers?.split(",").includes(controller) && path.posix.normalize(group) === group) return group;
  }
  return null;
}

async function containerPriority(root: string, memberships: string): Promise<ServicePriority> {
  const unified = containerGroup(memberships, "");
  if (unified !== null) {
    const { cpu, io, bfq } = await readCgroupWeights(path.join(root, unified));
    // Docker drivers can set BFQ directly or translate blkio weight to io.weight.
    const disk = bfq === SERVING_BLKIO_WEIGHT ? bfq : io ?? bfq;
    // The linear and logarithmic runc mappings for 51200 shares.
    const cpuMatches = cpu === 1953 || cpu === 2451;
    return { viewer: { cpu, io: disk }, agents: null, warning: !cpuMatches || (bfq !== SERVING_BLKIO_WEIGHT && io !== 10000) };
  }
  const read = async (controller: string, file: string) => {
    const group = containerGroup(memberships, controller);
    if (!group) return null;
    const value = (await readFile(path.join(root, controller, group, file), "utf8").catch(() => "")).trim();
    return /^\d+$/.test(value) ? Number(value) : null;
  };
  const [cpu, io] = await Promise.all([read("cpu", "cpu.shares"), read("blkio", "blkio.weight")]);
  return { viewer: { cpu, io }, agents: null, warning: cpu !== SERVING_CPU_SHARES || io !== SERVING_BLKIO_WEIGHT };
}

/** Read the effective weights from the cgroup that contains the Viewer. */
export async function readServicePriority({
  platform = process.platform,
  cgroupRoot = "/sys/fs/cgroup",
  memberships = "/proc/self/cgroup",
  serviceUnit = process.env.LLV_PRIORITY_SERVICE_UNIT,
  docker = process.env.LLV_DOCKER_NSENTER_SHIMS === "1",
} = {}): Promise<ServicePriority | undefined> {
  if (platform !== "linux") return undefined;
  const membership = await readFile(memberships, "utf8").catch(() => "");
  if (docker) return containerPriority(cgroupRoot, membership);
  const groups = viewerCgroup(membership, serviceUnit);
  if (!groups) return undefined;
  const [viewer, agents] = await Promise.all([
    effectiveWeights(path.join(cgroupRoot, groups.viewer), VIEWER_WEIGHT),
    effectiveWeights(path.join(cgroupRoot, groups.agents), AGENT_WEIGHT),
  ]);
  return { viewer, agents, warning: !groups.siblings || viewer.cpu !== VIEWER_WEIGHT || viewer.io !== VIEWER_WEIGHT
    || agents.cpu !== AGENT_WEIGHT || agents.io !== AGENT_WEIGHT };
}
