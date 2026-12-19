import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readServicePriority } from "./servicePriority";

// Run the diagnostic shell against fixture mounts as the current user.
async function runDockerReader(args: string[], signal: AbortSignal) {
  const { stdout } = await promisify(execFile)("/bin/sh", args, { signal, encoding: "utf8" });
  return stdout;
}

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

test("reports effective CPU and default I/O weights and flags missing controllers or misplaced units", async () => {
  const cgroupRoot = await mkdtemp(path.join(os.tmpdir(), "delegatus-priority-"));
  roots.push(cgroupRoot);
  const memberships = path.join(cgroupRoot, "memberships");
  const parent = "/user.slice/user-1000.slice/user@1000.service";
  const viewer = "/delegatus.slice/delegatus.service";
  const agents = "/delegatus.slice/delegatus-agents.slice";
  const make = async (unit: string, cpu: number, io: number | null) => {
    const group = path.join(cgroupRoot, parent, unit);
    await mkdir(group, { recursive: true });
    await writeFile(path.join(group, "cpu.weight"), `${cpu}\n`);
    if (io !== null) await writeFile(path.join(group, "io.weight"), `default ${io}\n8:0 99\n`);
  };
  await writeFile(memberships, `0::${parent}${viewer}\n`);
  await make(viewer, 1000, 1000);
  await make(agents, 20, null);
  const measure = () => readServicePriority({ platform: "linux", cgroupRoot, memberships, serviceUnit: "delegatus.service", docker: false });
  expect(await measure()).toEqual({ viewer: { cpu: 1000, io: 1000 }, agents: { cpu: 20, io: null }, warning: true });
  await make(agents, 100, 20);
  expect((await measure())?.warning).toBe(true);
  await make(agents, 20, 20);
  expect(await measure()).toEqual({ viewer: { cpu: 1000, io: 1000 }, agents: { cpu: 20, io: 20 }, warning: false });
  await writeFile(path.join(cgroupRoot, parent, viewer, "io.bfq.weight"), "default 181\n");
  await writeFile(path.join(cgroupRoot, parent, viewer, "io.weight"), "");
  await writeFile(path.join(cgroupRoot, parent, agents, "io.bfq.weight"), "default 20\n");
  await writeFile(path.join(cgroupRoot, parent, agents, "io.weight"), "");
  expect(await measure()).toEqual({ viewer: { cpu: 1000, io: 181, ioUnit: "bfq" }, agents: { cpu: 20, io: 20, ioUnit: "bfq" }, warning: false });
  // The raw BFQ value can happen to equal the requested systemd weight.
  await writeFile(path.join(cgroupRoot, parent, viewer, "io.bfq.weight"), "default 1000\n");
  expect((await measure())?.warning).toBe(true);
  await writeFile(path.join(cgroupRoot, parent, viewer, "io.bfq.weight"), "181\n");
  expect((await measure())?.warning).toBe(false);
  await writeFile(path.join(cgroupRoot, parent, agents, "io.bfq.weight"), "default 21\n");
  expect(await measure()).toMatchObject({ agents: { cpu: 20, io: 21, ioUnit: "bfq" }, warning: true });
  await writeFile(path.join(cgroupRoot, parent, agents, "io.bfq.weight"), "default 20\n");
  await writeFile(path.join(cgroupRoot, parent, agents, "io.weight"), "default 20\n");
  const misplaced = "/app.slice/delegatus.service";
  await make(misplaced, 1000, 1000);
  await writeFile(memberships, `0::${parent}${misplaced}\n`);
  expect((await measure())?.warning).toBe(true);
  await writeFile(memberships, `0::${parent}/app.slice/terminal.scope\n`);
  expect(await measure()).toBeUndefined();
  expect(await readServicePriority({ platform: "darwin", cgroupRoot, memberships })).toBeUndefined();
});

test.skipIf(process.platform === "win32").each(["_viewer.service", "viewer:blue.service", String.raw`viewer@blue\x20team.service`])("reads the custom serving unit %s", async unit => {
  const cgroupRoot = await mkdtemp(path.join(os.tmpdir(), "delegatus-custom-priority-"));
  roots.push(cgroupRoot);
  const memberships = path.join(cgroupRoot, "memberships");
  const parent = "/user.slice/user-501.slice/user@501.service/delegatus.slice";
  const component = unit === "_viewer.service" ? "__viewer.service" : unit;
  await writeFile(memberships, `0::${parent}/${component}\n`);
  const group = path.join(cgroupRoot, parent, component);
  await mkdir(group, { recursive: true });
  await writeFile(path.join(group, "cpu.weight"), "1000");
  expect(await readServicePriority({ platform: "linux", cgroupRoot, memberships, serviceUnit: unit, docker: false }))
    .toMatchObject({ viewer: { cpu: 1000, io: null }, warning: true });
});

test.skipIf(process.platform === "win32")("Docker compares the serving scope and the gate branch under their common parent", async () => {
  const cgroupRoot = await mkdtemp(path.join(os.tmpdir(), "delegatus-container-priority-"));
  roots.push(cgroupRoot);
  const memberships = path.join(cgroupRoot, "memberships"), mountinfo = path.join(cgroupRoot, "mountinfo");
  const group = "/user.slice/docker-fixture.scope", gateBranch = "/user.slice/user-501.slice";
  const scope = path.join(cgroupRoot, group), peer = path.join(cgroupRoot, gateBranch);
  await mkdir(scope, { recursive: true });
  await mkdir(peer, { recursive: true });
  await writeFile(mountinfo, `11 10 0:11 / ${cgroupRoot} rw - cgroup2 cgroup rw\n`);
  await writeFile(memberships, `0::${group}\n`);
  const measure = () => readServicePriority({ platform: "linux", cgroupRoot, memberships, mountinfo, uid: 501, docker: true, runDockerReader });
  expect(await measure()).toMatchObject({ viewer: { cpu: null, io: null }, warning: true });
  await writeFile(path.join(scope, "cpu.weight"), "2451");
  await writeFile(path.join(scope, "io.weight"), "default 10000");
  await writeFile(path.join(peer, "cpu.weight"), "100");
  await writeFile(path.join(peer, "io.weight"), "default 100");
  expect(await measure()).toMatchObject({ viewer: { cpu: 2451, io: 10000 }, warning: false,
    gateComparison: { viewerCpuGroup: group, viewerIoGroup: group, gateBranch, gateBranchWeights: { cpu: 100, io: 100 } } });
  // An incomplete host read cannot certify the comparison, even if all the
  // local fixture files happen to contain the requested values.
  expect(await readServicePriority({ platform: "linux", cgroupRoot, memberships, mountinfo,
    uid: 501, docker: true, runDockerReader: async () => "partial" }))
    .toMatchObject({ viewer: { cpu: 2451, io: 10000 }, warning: true });
  await writeFile(path.join(peer, "io.bfq.weight"), "100");
  await writeFile(path.join(scope, "io.bfq.weight"), "default 500");
  expect(await measure()).toMatchObject({ viewer: { cpu: 2451, io: 500, ioUnit: "bfq" }, warning: true });
  await writeFile(path.join(scope, "io.bfq.weight"), "");
  expect(await measure()).toMatchObject({ viewer: { io: null, ioUnit: "bfq" }, warning: true });
  await writeFile(path.join(scope, "io.bfq.weight"), "1000");
  await writeFile(path.join(scope, "cpu.weight"), "1953");
  expect((await measure())?.warning).toBe(false);
  await writeFile(path.join(peer, "cpu.weight"), "1953");
  expect((await measure())?.warning).toBe(true);
  await writeFile(path.join(peer, "cpu.weight"), "100");
  await writeFile(path.join(peer, "io.bfq.weight"), "1000");
  expect((await measure())?.warning).toBe(true);
  // A correct leaf in the old topology cannot establish relative priority.
  const legacy = "/system.slice/docker-fixture.scope";
  await mkdir(path.join(cgroupRoot, legacy), { recursive: true });
  await writeFile(path.join(cgroupRoot, legacy, "cpu.weight"), "2451");
  await writeFile(path.join(cgroupRoot, legacy, "io.weight"), "default 10000");
  await writeFile(memberships, `0::${legacy}\n`);
  expect(await measure()).toMatchObject({ viewer: { cpu: 2451, io: 10000 }, warning: true });
});

test.skipIf(process.platform === "win32").each(["/", "/docker/fixture"])("reads v1 CPU and disk weights relative to controller root %s", async mountRoot => {
  const cgroupRoot = await mkdtemp(path.join(os.tmpdir(), "delegatus-cgroup-"));
  roots.push(cgroupRoot);
  const memberships = path.join(cgroupRoot, "memberships");
  const mountinfo = path.join(cgroupRoot, "mountinfo");
  const measure = () => readServicePriority({ platform: "linux", cgroupRoot, memberships, mountinfo, docker: true, runDockerReader });
  const unified = mountRoot === "/" ? "" : "0::/docker/fixture\n";
  await writeFile(memberships, unified + "2:cpu,cpuacct:/docker/fixture\n3:blkio:/docker/fixture\n");
  const cpuMount = path.join(cgroupRoot, "cpu,cpuacct");
  const diskMount = path.join(cgroupRoot, "blkio");
  await writeFile(mountinfo, `11 10 0:11 ${mountRoot} ${cpuMount} rw - cgroup cgroup rw,cpu,cpuacct\n12 10 0:12 ${mountRoot} ${diskMount} rw - cgroup cgroup rw,blkio\n`);
  const relative = path.relative(mountRoot, "/docker/fixture");
  const cpu = path.join(cpuMount, relative), disk = path.join(diskMount, relative);
  await mkdir(cpu, { recursive: true });
  await mkdir(disk, { recursive: true });
  await writeFile(path.join(cpu, "cpu.shares"), "51200");
  await writeFile(path.join(disk, "blkio.weight"), "1000");
  await writeFile(path.join(disk, "blkio.bfq.weight"), "555");
  expect(await measure()).toMatchObject({ viewer: { cpu: 51200, io: 1000 }, agents: null, warning: true });
  await rm(path.join(disk, "blkio.weight"));
  expect(await measure()).toMatchObject({ viewer: { cpu: 51200, io: 555, ioUnit: "bfq" }, agents: null, warning: true });
  await writeFile(path.join(disk, "blkio.bfq.weight"), "1000");
  expect(await measure()).toMatchObject({ viewer: { cpu: 51200, io: 1000, ioUnit: "bfq" }, agents: null, warning: true });
  await rm(path.join(disk, "blkio.bfq.weight"));
  expect(await measure()).toMatchObject({ viewer: { cpu: 51200, io: null }, agents: null, warning: true });
  await writeFile(memberships, "0::/docker/fixture\n2:cpu,cpuacct:/docker/fixture\n");
  expect(await measure()).toMatchObject({ viewer: { cpu: 51200, io: null }, warning: true });
  // The remaining disk controller can use its own unified submount.
  const unifiedMount = path.join(cgroupRoot, "unified");
  await mkdir(unifiedMount);
  await writeFile(mountinfo, `11 10 0:11 ${mountRoot} ${cpuMount} rw - cgroup cgroup rw,cpu,cpuacct\n13 10 0:13 /docker/fixture ${unifiedMount} rw - cgroup2 cgroup rw\n`);
  await writeFile(path.join(unifiedMount, "io.weight"), "default 10000");
  expect(await measure()).toMatchObject({ viewer: { cpu: 51200, io: 10000 }, warning: true });
  await writeFile(memberships, "2:cpu,cpuacct:/../elsewhere\n");
  expect(await measure()).toMatchObject({ viewer: { cpu: null, io: null }, agents: null, warning: true });
});
