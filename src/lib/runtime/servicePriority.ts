import { readFile } from "node:fs/promises";
import path from "node:path";
import { AGENT_WEIGHT, VIEWER_WEIGHT, effectiveWeights, viewerCgroup } from "../../../bin/service-priority.mjs";

type ResourceWeights = Awaited<ReturnType<typeof effectiveWeights>>;

export interface ServicePriority {
  viewer: ResourceWeights;
  agents: ResourceWeights;
  warning: boolean;
}

/** Read the effective weights from the cgroup that contains the Viewer. */
export async function readServicePriority({
  platform = process.platform,
  cgroupRoot = "/sys/fs/cgroup",
  memberships = "/proc/self/cgroup",
} = {}): Promise<ServicePriority | undefined> {
  if (platform !== "linux") return undefined;
  const groups = viewerCgroup(await readFile(memberships, "utf8").catch(() => ""));
  if (!groups) return undefined;
  const [viewer, agents] = await Promise.all([
    effectiveWeights(path.join(cgroupRoot, groups.viewer), VIEWER_WEIGHT),
    effectiveWeights(path.join(cgroupRoot, groups.agents), AGENT_WEIGHT),
  ]);
  return { viewer, agents, warning: !groups.siblings || viewer.cpu !== VIEWER_WEIGHT || viewer.io !== VIEWER_WEIGHT
    || agents.cpu !== AGENT_WEIGHT || agents.io !== AGENT_WEIGHT };
}
