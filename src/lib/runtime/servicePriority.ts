import { readFile } from "node:fs/promises";
import path from "node:path";
import { AGENT_WEIGHT, VIEWER_WEIGHT, weightsMatch, readCgroupWeights, viewerCgroup } from "../../../bin/service-priority.mjs";

import { SERVING_BLKIO_WEIGHT, SERVING_CPU_SHARES } from "../../runtime-host/containerPriority";

interface ResourceWeights {
  cpu: number | null;
  io: number | null;
  ioUnit?: "bfq";
}

function observedWeights({ cpu, io, bfq }: Awaited<ReturnType<typeof readCgroupWeights>>): ResourceWeights {
  return io === null && bfq !== null ? { cpu, io: bfq, ioUnit: "bfq" } : { cpu, io };
}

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

/** A controller mount may expose the container's subtree or the full hierarchy. */
function controllerDirectory(mounts: string, controller: string, group: string, root: string) {
  const decode = (value: string) => value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  let directory: string | null = null;
  let longest = -1;
  for (const line of mounts.split("\n")) {
    const [mount, filesystem] = line.split(" - ");
    const [type, , options] = filesystem?.split(" ") ?? [];
    if (!mount || type !== "cgroup" || !options?.split(",").includes(controller)) continue;
    const [, , , rawRoot, rawPoint] = mount.split(" ");
    if (!rawRoot || !rawPoint) continue;
    const subtree = decode(rawRoot), point = decode(rawPoint);
    if (point !== root && !point.startsWith(root + "/")) continue;
    const relative = path.posix.relative(subtree, group);
    if (relative === ".." || relative.startsWith("../") || subtree.length <= longest) continue;
    directory = path.join(point, relative);
    longest = subtree.length;
  }
  return directory;
}

async function containerPriority(root: string, memberships: string, mountinfo: string): Promise<ServicePriority> {
  const unified = containerGroup(memberships, "");
  // A hybrid host can still mount both resource controllers on v1.
  if (unified !== null && !(containerGroup(memberships, "cpu") && containerGroup(memberships, "blkio"))) {
    const { cpu, io, bfq } = await readCgroupWeights(path.join(root, unified));
    // Docker drivers can set BFQ directly or translate blkio weight to io.weight.
    const viewer = observedWeights({ cpu, io: bfq === SERVING_BLKIO_WEIGHT ? null : io, bfq });
    // The linear and logarithmic runc mappings for 51200 shares.
    const cpuMatches = cpu === 1953 || cpu === 2451;
    return { viewer, agents: null, warning: !cpuMatches || (bfq !== SERVING_BLKIO_WEIGHT && io !== 10000) };
  }
  const mounts = await readFile(mountinfo, "utf8").catch(() => "");
  const directory = (controller: string) => {
    const group = containerGroup(memberships, controller);
    return group && controllerDirectory(mounts, controller, group, root);
  };
  const read = async (dir: string | null, file: string) => {
    if (!dir) return null;
    const value = (await readFile(path.join(dir, file), "utf8").catch(() => "")).trim();
    return /^\d+$/.test(value) ? Number(value) : null;
  };
  const blkio = directory("blkio");
  const [cpu, io, bfq] = await Promise.all([read(directory("cpu"), "cpu.shares"), read(blkio, "blkio.weight"), read(blkio, "blkio.bfq.weight")]);
  const viewer = observedWeights({ cpu, io, bfq });
  return { viewer, agents: null, warning: cpu !== SERVING_CPU_SHARES || viewer.io !== SERVING_BLKIO_WEIGHT };
}

/** Read the effective weights from the cgroup that contains the Viewer. */
export async function readServicePriority({
  platform = process.platform,
  cgroupRoot = "/sys/fs/cgroup",
  memberships = "/proc/self/cgroup",
  mountinfo = "/proc/self/mountinfo",
  serviceUnit = process.env.LLV_PRIORITY_SERVICE_UNIT,
  docker = process.env.LLV_DOCKER_NSENTER_SHIMS === "1",
} = {}): Promise<ServicePriority | undefined> {
  if (platform !== "linux") return undefined;
  const membership = await readFile(memberships, "utf8").catch(() => "");
  if (docker) return containerPriority(cgroupRoot, membership, mountinfo);
  const groups = viewerCgroup(membership, serviceUnit);
  if (!groups) return undefined;
  const [viewer, agents] = await Promise.all([
    readCgroupWeights(path.join(cgroupRoot, groups.viewer)),
    readCgroupWeights(path.join(cgroupRoot, groups.agents)),
  ]);
  return { viewer: observedWeights(viewer), agents: observedWeights(agents),
    warning: !groups.siblings || !weightsMatch(viewer, VIEWER_WEIGHT) || !weightsMatch(agents, AGENT_WEIGHT) };
}
