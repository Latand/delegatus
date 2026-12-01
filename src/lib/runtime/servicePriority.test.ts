import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readServicePriority } from "./servicePriority";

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

test.skipIf(process.platform === "win32").each(["viewer:blue.service", String.raw`viewer@blue\x20team.service`])("reads the custom serving unit %s", async unit => {
  const cgroupRoot = await mkdtemp(path.join(os.tmpdir(), "delegatus-custom-priority-"));
  roots.push(cgroupRoot);
  const memberships = path.join(cgroupRoot, "memberships");
  const parent = "/user.slice/user-501.slice/user@501.service/delegatus.slice";
  await writeFile(memberships, `0::${parent}/${unit}\n`);
  const group = path.join(cgroupRoot, parent, unit);
  await mkdir(group, { recursive: true });
  await writeFile(path.join(group, "cpu.weight"), "1000");
  expect(await readServicePriority({ platform: "linux", cgroupRoot, memberships, serviceUnit: unit, docker: false }))
    .toMatchObject({ viewer: { cpu: 1000, io: null }, warning: true });
});

test("reads Docker weights in its own cgroup namespace and reports missing or default controllers", async () => {
  const cgroupRoot = await mkdtemp(path.join(os.tmpdir(), "delegatus-container-priority-"));
  roots.push(cgroupRoot);
  const memberships = path.join(cgroupRoot, "memberships");
  const measure = () => readServicePriority({ platform: "linux", cgroupRoot, memberships, docker: true });
  await writeFile(memberships, "0::/\n");
  expect(await measure()).toEqual({ viewer: { cpu: null, io: null }, agents: null, warning: true });
  await writeFile(path.join(cgroupRoot, "cpu.weight"), "1953\n");
  await writeFile(path.join(cgroupRoot, "io.weight"), "default 100\n");
  expect((await measure())?.warning).toBe(true);
  await writeFile(path.join(cgroupRoot, "io.bfq.weight"), "1000\n");
  expect(await measure()).toEqual({ viewer: { cpu: 1953, io: 1000, ioUnit: "bfq" }, agents: null, warning: false });
  await writeFile(path.join(cgroupRoot, "cpu.weight"), "100\n");
  expect((await measure())?.warning).toBe(true);

  await writeFile(path.join(cgroupRoot, "cpu.weight"), "2451\n");
  await writeFile(path.join(cgroupRoot, "io.weight"), "default 10000\n");
  await rm(path.join(cgroupRoot, "io.bfq.weight"));
  expect((await measure())?.warning).toBe(false);
});

test.skipIf(process.platform === "win32").each(["/", "/docker/fixture"])("reads v1 CPU and disk weights relative to controller root %s", async mountRoot => {
  const cgroupRoot = await mkdtemp(path.join(os.tmpdir(), "delegatus-cgroup-"));
  roots.push(cgroupRoot);
  const memberships = path.join(cgroupRoot, "memberships");
  const mountinfo = path.join(cgroupRoot, "mountinfo");
  const measure = () => readServicePriority({ platform: "linux", cgroupRoot, memberships, mountinfo, docker: true });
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
  expect(await measure()).toEqual({ viewer: { cpu: 51200, io: 1000 }, agents: null, warning: false });
  await rm(path.join(disk, "blkio.weight"));
  expect(await measure()).toEqual({ viewer: { cpu: 51200, io: 555, ioUnit: "bfq" }, agents: null, warning: true });
  await writeFile(path.join(disk, "blkio.bfq.weight"), "1000");
  expect(await measure()).toEqual({ viewer: { cpu: 51200, io: 1000, ioUnit: "bfq" }, agents: null, warning: false });
  await rm(path.join(disk, "blkio.bfq.weight"));
  expect(await measure()).toEqual({ viewer: { cpu: 51200, io: null }, agents: null, warning: true });
  await writeFile(memberships, "2:cpu,cpuacct:/../elsewhere\n");
  expect(await measure()).toEqual({ viewer: { cpu: null, io: null }, agents: null, warning: true });
});
