import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { AGENT_WEIGHT, VIEWER_WEIGHT, weightsMatch, readCgroupWeights, viewerCgroup } from "../../../bin/service-priority.mjs";

import { hostCommandArgs } from "../state/hostTempViews";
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

type FileValue = string | null | undefined;
type FileContents = Map<string, FileValue>;
type ReadFiles = (files: string[]) => Promise<FileContents>;
const exec = promisify(execFile);

// Missing files may select a different kernel interface. Unreadable files
// and empty files leave the applicable weight unknown. Procfs and cgroup
// controller files contain text, so NUL frames each result unambiguously.
const readBatch = `
for file do
  if [ ! -e "$file" ] && [ -x "\${file%/*}" ]; then
    printf 'm\\0'
  elif value=$(/bin/cat -- "$file"); then
    printf 'v%s\\0' "$value"
  else
    printf 'e\\0'
  fi
done`;

async function runHostReader(args: string[], signal: AbortSignal): Promise<string> {
  // Next.js requires NODE_ENV on ProcessEnv, but this shell gets only PATH and LC_ALL.
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
  const { stdout } = await exec("/usr/bin/nsenter",
    ["--cgroup", "--no-fork", ...hostCommandArgs(1, "/bin/sh", args)],
    { signal, encoding: "utf8", maxBuffer: 1024 * 1024, env: env as NodeJS.ProcessEnv });
  return stdout;
}

function hostFiles(run: typeof runHostReader, signal: AbortSignal): ReadFiles {
  return async files => {
    if (!files.length) return new Map();
    const output = await run(["-c", readBatch, "cgroup-reader", ...files], signal);
    const records = output.split("\0");
    if (records.pop() !== "" || records.length !== files.length) throw new Error("Incomplete cgroup read");
    return new Map<string, FileValue>(files.map((file, i) => {
      const record = records[i]!;
      if (record.startsWith("v")) return [file, record.slice(1)] as const;
      if (record === "m" || record === "e") return [file, record === "m" ? undefined : null] as const;
      throw new Error("Invalid cgroup read");
    }));
  };
}

const localFiles: ReadFiles = async files => new Map<string, FileValue>(await Promise.all(files.map(async file => {
  try { return [file, await readFile(file, "utf8")] as const; }
  catch (error) { return [file, (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null] as const; }
})));

function kernelWeight(files: FileContents, name: string): number | null | undefined {
  const raw = files.get(name);
  if (raw == null) return raw;
  const contents = raw.trim();
  const value = /^default\s+(\d+)$/m.exec(contents)?.[1] ?? contents;
  return /^[1-9]\d*$/.test(value) ? Number(value) : null;
}

async function containerPriority(root: string, membershipFile: string, mountinfo: string, uid: number, read: ReadFiles): Promise<ServicePriority> {
  const topology = await read([membershipFile, mountinfo]);
  const memberships = topology.get(membershipFile) ?? "", mounts = topology.get(mountinfo) ?? "";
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
  const diskFiles = disk.unified ? ["io.bfq.weight", "io.weight"] as const : ["blkio.weight", "blkio.bfq.weight"] as const;
  const branches = ["directory", "sibling"] as const;
  const files = await read(branches.flatMap(branch => {
    const cpuDir = cpu[branch], diskDir = disk[branch];
    return [...(cpuDir ? [path.join(cpuDir, cpuFile)] : []), ...(diskDir ? diskFiles.map(file => path.join(diskDir, file)) : [])];
  }));
  const weights = (branch: typeof branches[number]): ResourceWeights => {
    const cpuDir = cpu[branch], diskDir = disk[branch];
    const cpuWeight = cpuDir ? kernelWeight(files, path.join(cpuDir, cpuFile)) ?? null : null;
    if (!diskDir) return { cpu: cpuWeight, io: null };
    const preferred = kernelWeight(files, path.join(diskDir, diskFiles[0]));
    if (preferred !== undefined) return disk.unified
      ? { cpu: cpuWeight, io: preferred, ioUnit: "bfq" } : { cpu: cpuWeight, io: preferred };
    const fallback = kernelWeight(files, path.join(diskDir, diskFiles[1]));
    return !disk.unified && fallback !== undefined
      ? { cpu: cpuWeight, io: fallback, ioUnit: "bfq" } : { cpu: cpuWeight, io: fallback ?? null };
  };
  const viewer = weights("directory"), gateBranchWeights = weights("sibling");
  const servingCpu = viewer.cpu;
  // runc uses either a linear or a logarithmic conversion for CPU shares.
  const cpuMatches = cpu.unified ? servingCpu === 1953 || servingCpu === 2451 : servingCpu === SERVING_CPU_SHARES;
  const expectedIo = disk.unified && !viewer.ioUnit ? 10000 : SERVING_BLKIO_WEIGHT;
  const outranksGate = viewer.cpu !== null && gateBranchWeights.cpu !== null && viewer.cpu > gateBranchWeights.cpu
    && viewer.io !== null && gateBranchWeights.io !== null && viewer.ioUnit === gateBranchWeights.ioUnit && viewer.io > gateBranchWeights.io;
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
  runDockerReader = runHostReader,
  serviceUnit = process.env.LLV_PRIORITY_SERVICE_UNIT,
  docker = process.env.LLV_DOCKER_NSENTER_SHIMS === "1",
} = {}): Promise<ServicePriority | undefined> {
  if (platform !== "linux") return undefined;
  if (docker) {
    try {
      return await containerPriority(cgroupRoot, memberships, mountinfo, uid, hostFiles(runDockerReader, AbortSignal.timeout(2000)));
    } catch {
      // A private mount can still report the serving weights when the host
      // reader is unavailable. Its view cannot prove the host comparison.
      const local = await containerPriority(cgroupRoot, memberships, mountinfo, uid, localFiles);
      return { ...local, warning: true };
    }
  }
  const membership = await readFile(memberships, "utf8").catch(() => "");
  const groups = viewerCgroup(membership, serviceUnit);
  if (!groups) return undefined;
  const [viewer, agents] = await Promise.all([
    readCgroupWeights(path.join(cgroupRoot, groups.viewer)),
    readCgroupWeights(path.join(cgroupRoot, groups.agents)),
  ]);
  return { viewer: observedWeights(viewer), agents: observedWeights(agents),
    warning: !groups.siblings || !weightsMatch(viewer, VIEWER_WEIGHT) || !weightsMatch(agents, AGENT_WEIGHT) };
}
