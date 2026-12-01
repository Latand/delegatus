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
  /** Effective agent-slice weights on user-service installations. */
  agents: ResourceWeights | null;
  /** The branches which compete at user.slice on a managed Docker install. */
  gateComparison?: {
    viewerCpuGroup: string | null;
    viewerIoGroup: string | null;
    gateBranch: string;
    gateBranchWeights: ResourceWeights;
  };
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
    const matches = controller === "" ? type === "cgroup2" : type === "cgroup" && options?.split(",").includes(controller);
    if (!mount || !matches) continue;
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

/** Only ENOENT permits switching disk interfaces. An unreadable or malformed
 * value on the applicable interface must remain visible as a missing weight. */
async function kernelWeight(directory: string | null, file: string): Promise<number | null | undefined> {
  if (!directory) return undefined;
  try {
    const contents = (await readFile(path.join(directory, file), "utf8")).trim();
    const value = /^default\s+(\d+)$/m.exec(contents)?.[1] ?? contents;
    return /^[1-9]\d*$/.test(value) ? Number(value) : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

async function dockerDiskWeight(directory: string | null, unified: boolean): Promise<Omit<ResourceWeights, "cpu">> {
  const preferred = await kernelWeight(directory, unified ? "io.bfq.weight" : "blkio.weight");
  if (preferred !== undefined) return unified ? { io: preferred, ioUnit: "bfq" } : { io: preferred };
  const fallback = await kernelWeight(directory, unified ? "io.weight" : "blkio.bfq.weight");
  return !unified && fallback !== undefined ? { io: fallback, ioUnit: "bfq" } : { io: fallback ?? null };
}

async function containerPriority(root: string, memberships: string, mountinfo: string, uid: number): Promise<ServicePriority> {
  const mounts = await readFile(mountinfo, "utf8").catch(() => "");
  const gateBranch = `/user.slice/user-${uid}.slice`;
  const resource = (name: string) => {
    const groupV1 = containerGroup(memberships, name);
    const controller = groupV1 === null ? "" : name;
    const group = groupV1 ?? containerGroup(memberships, "");
    const directory = group && controllerDirectory(mounts, controller, group, root);
    const sibling = group && group !== gateBranch && path.posix.dirname(group) === "/user.slice"
      ? controllerDirectory(mounts, controller, gateBranch, root) : null;
    return { group, directory, sibling, unified: controller === "" };
  };
  const cpu = resource("cpu"), disk = resource("blkio");
  const cpuFile = cpu.unified ? "cpu.weight" : "cpu.shares";
  const [servingCpu, servingIo, gateCpu, gateIo] = await Promise.all([
    kernelWeight(cpu.directory, cpuFile), dockerDiskWeight(disk.directory, disk.unified),
    kernelWeight(cpu.sibling, cpuFile), dockerDiskWeight(disk.sibling, disk.unified),
  ]);
  const viewer = { cpu: servingCpu ?? null, ...servingIo };
  const gateBranchWeights = { cpu: gateCpu ?? null, ...gateIo };
  // runc uses either a linear or a logarithmic conversion for CPU shares.
  const cpuMatches = cpu.unified ? servingCpu === 1953 || servingCpu === 2451 : servingCpu === SERVING_CPU_SHARES;
  const expectedIo = disk.unified && !viewer.ioUnit ? 10000 : SERVING_BLKIO_WEIGHT;
  const outranksGate = viewer.cpu !== null && gateBranchWeights.cpu !== null && viewer.cpu > gateBranchWeights.cpu
    && viewer.io !== null && gateIo.io !== null && viewer.ioUnit === gateIo.ioUnit && viewer.io > gateIo.io;
  return { viewer, agents: null, warning: !cpuMatches || viewer.io !== expectedIo || !outranksGate,
    gateComparison: { viewerCpuGroup: cpu.group, viewerIoGroup: disk.group, gateBranch, gateBranchWeights } };
}

/** Read the effective weights from the cgroup that contains the Viewer. */
export async function readServicePriority({
  platform = process.platform,
  cgroupRoot = "/sys/fs/cgroup",
  memberships = "/proc/self/cgroup",
  uid = process.getuid?.() ?? -1,
  mountinfo = "/proc/self/mountinfo",
  serviceUnit = process.env.LLV_PRIORITY_SERVICE_UNIT,
  docker = process.env.LLV_DOCKER_NSENTER_SHIMS === "1",
} = {}): Promise<ServicePriority | undefined> {
  if (platform !== "linux") return undefined;
  const membership = await readFile(memberships, "utf8").catch(() => "");
  if (docker) return containerPriority(cgroupRoot, membership, mountinfo, uid);
  const groups = viewerCgroup(membership, serviceUnit);
  if (!groups) return undefined;
  const [viewer, agents] = await Promise.all([
    readCgroupWeights(path.join(cgroupRoot, groups.viewer)),
    readCgroupWeights(path.join(cgroupRoot, groups.agents)),
  ]);
  return { viewer: observedWeights(viewer), agents: observedWeights(agents),
    warning: !groups.siblings || !weightsMatch(viewer, VIEWER_WEIGHT) || !weightsMatch(agents, AGENT_WEIGHT) };
}
