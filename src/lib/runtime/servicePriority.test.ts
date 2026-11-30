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
  const measure = () => readServicePriority({ platform: "linux", cgroupRoot, memberships });
  expect(await measure()).toEqual({ viewer: { cpu: 1000, io: 1000 }, agents: { cpu: 20, io: null }, warning: true });
  await make(agents, 100, 20);
  expect((await measure())?.warning).toBe(true);
  await make(agents, 20, 20);
  expect(await measure()).toEqual({ viewer: { cpu: 1000, io: 1000 }, agents: { cpu: 20, io: 20 }, warning: false });
  await writeFile(path.join(cgroupRoot, parent, viewer, "io.bfq.weight"), "default 181\n");
  await writeFile(path.join(cgroupRoot, parent, viewer, "io.weight"), "");
  await writeFile(path.join(cgroupRoot, parent, agents, "io.bfq.weight"), "default 20\n");
  await writeFile(path.join(cgroupRoot, parent, agents, "io.weight"), "");
  expect(await measure()).toEqual({ viewer: { cpu: 1000, io: 1000 }, agents: { cpu: 20, io: 20 }, warning: false });
  await writeFile(path.join(cgroupRoot, parent, agents, "io.bfq.weight"), "default 21\n");
  expect((await measure())?.warning).toBe(true);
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
