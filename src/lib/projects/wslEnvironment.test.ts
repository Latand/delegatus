import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, test } from "bun:test";

import {
  automountRootFromWslConf,
  isWslFrom,
  listWindowsDrives,
  runWslpath,
  toLinuxPath,
  windowsDrives,
  wslPickerInfo,
  type WslContext,
} from "./wslEnvironment";

const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-wsl-env-")));
/* A fake automount root: C is mounted and readable, D is mounted and
   unreadable, E is mounted in the table but missing on disk, F is on disk but
   not a mount point, and `wsl` is a Linux folder WSL itself keeps there. */
const MOUNT_ROOT = path.join(SANDBOX, "win dows") + "/";
for (const letter of ["c", "d", "f", "wsl"]) fs.mkdirSync(MOUNT_ROOT + letter, { recursive: true });
fs.chmodSync(MOUNT_ROOT + "d", 0o000);
const escaped = MOUNT_ROOT.replace(/ /g, "\\040");
const MOUNTS = [
  `C:\\134 ${escaped}c 9p rw,relatime 0 0`,
  `D:\\134 ${escaped}d 9p rw,relatime 0 0`,
  `E:\\134 ${escaped}e 9p rw,relatime 0 0`,
  `none ${escaped}wsl tmpfs rw 0 0`,
  "/dev/sdc / ext4 rw 0 0",
].join("\n") + "\n";
const MOUNTS_FILE = path.join(SANDBOX, "mounts");
fs.writeFileSync(MOUNTS_FILE, MOUNTS);
const CONTEXT: WslContext = { mountRoot: MOUNT_ROOT, distro: "Ubuntu", mountsFile: MOUNTS_FILE };

afterAll(() => {
  fs.chmodSync(MOUNT_ROOT + "d", 0o755);
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

test("WSL is recognized from WSL_DISTRO_NAME or a Microsoft kernel, and only on Linux", () => {
  expect(isWslFrom({ WSL_DISTRO_NAME: "Ubuntu" }, "", "linux")).toBe(true);
  expect(isWslFrom({}, "Linux version 6.6.87.2-microsoft-standard-WSL2 (root@host) (gcc) #1 SMP", "linux")).toBe(true);
  expect(isWslFrom({}, "Linux version 6.8.0-45-generic (buildd@host) (gcc) #45-Ubuntu SMP", "linux")).toBe(false);
  expect(isWslFrom({ WSL_DISTRO_NAME: "  " }, "", "linux")).toBe(false);
  expect(isWslFrom({ WSL_DISTRO_NAME: "Ubuntu" }, "microsoft", "darwin")).toBe(false);
  expect(isWslFrom({ WSL_DISTRO_NAME: "Ubuntu" }, "microsoft", "win32")).toBe(false);
});

test("the automount root is read from wsl.conf, with /mnt/ as the default", () => {
  expect(automountRootFromWslConf("")).toBe("/mnt/");
  expect(automountRootFromWslConf("[boot]\nsystemd=true\n[automount]\nroot = /win\n")).toBe("/win/");
  expect(automountRootFromWslConf("[automount]\nroot = \"/\" # drives at the top\n")).toBe("/");
  expect(automountRootFromWslConf("[network]\nroot = /elsewhere\n")).toBe("/mnt/");
  expect(automountRootFromWslConf("[automount]\nroot = relative\n")).toBe("/mnt/");
});

test("only drives that are mounted and readable are listed, under the automount root", () => {
  expect(listWindowsDrives(MOUNT_ROOT, MOUNTS)).toEqual([MOUNT_ROOT + "c"]);
  expect(windowsDrives(CONTEXT)).toEqual([MOUNT_ROOT + "c"]);
  expect(wslPickerInfo(CONTEXT)).toEqual({ mountRoot: MOUNT_ROOT, distro: "Ubuntu", drives: [MOUNT_ROOT + "c"] });
  expect(listWindowsDrives(MOUNT_ROOT, "")).toEqual([]);
});

test("drive listing accepts 9p and drvfs and skips other filesystems", () => {
  fs.mkdirSync(MOUNT_ROOT + "x");
  const mounts = [
    `/dev/sdb ${escaped}x ext4 rw 0 0`,
    `F:\\134 ${escaped}f drvfs rw 0 0`,
    `C:\\134 ${escaped}c 9p rw 0 0`,
  ].join("\n");
  expect(listWindowsDrives(MOUNT_ROOT, mounts)).toEqual([MOUNT_ROOT + "c", MOUNT_ROOT + "f"]);
});

test("off WSL there are no drives and nothing is told to the picker", () => {
  expect(windowsDrives(null)).toEqual([]);
  expect(wslPickerInfo(null)).toBeNull();
});

test("wslpath answers the conversion when it can", async () => {
  const calls: string[] = [];
  const answer = await toLinuxPath("D:\\projects\\foo\\", CONTEXT, async (value) => { calls.push(value); return "/mnt/d/projects/foo/"; });
  expect(answer).toBe("/mnt/d/projects/foo");
  expect(calls).toEqual(["D:\\projects\\foo\\"]);
});

test("without wslpath the manual rule converts, and nothing else is ever handed to it", async () => {
  const none = async () => null;
  expect(await toLinuxPath("D:\\projects\\foo", CONTEXT, none)).toBe(`${MOUNT_ROOT}d/projects/foo`);
  expect(await toLinuxPath("\\\\wsl$\\ubuntu\\srv\\repos", CONTEXT, none)).toBe("/srv/repos");
  const calls: string[] = [];
  const spy = async (value: string) => { calls.push(value); return "/somewhere"; };
  expect(await toLinuxPath("/home/user/x", CONTEXT, spy)).toBe("/home/user/x");
  expect(await toLinuxPath("\\\\wsl$\\Debian\\srv", CONTEXT, spy)).toBe("\\\\wsl$\\Debian\\srv");
  expect(await toLinuxPath("D:\\projects", null, spy)).toBe("D:\\projects");
  expect(calls).toEqual([]);
});

test("wslpath that is missing, failing or slow falls back within its deadline", async () => {
  const bin = path.join(SANDBOX, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const write = (name: string, body: string) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  /* Answers "<flag> -> /mnt/d/<value>" shaped as wslpath would: one absolute line. */
  const echo = write("wslpath-echo", '[ "$1" = "-u" ] && printf "/mnt/d/%s\\n" "$2"');
  const failing = write("wslpath-fail", "echo 'wslpath: bad path' >&2; exit 1");
  const slow = write("wslpath-slow", "exec sleep 5");
  const relative = write("wslpath-relative", "echo not/absolute");

  expect(await runWslpath("projects", { command: echo })).toBe("/mnt/d/projects");
  expect(await runWslpath("D:\\x", { command: path.join(bin, "missing") })).toBeNull();
  expect(await runWslpath("D:\\x", { command: failing })).toBeNull();
  expect(await runWslpath("D:\\x", { command: relative })).toBeNull();
  const started = Date.now();
  expect(await runWslpath("D:\\x", { command: slow, timeoutMs: 150 })).toBeNull();
  expect(Date.now() - started).toBeLessThan(3000);

  const fallback = await toLinuxPath("D:\\projects\\foo", CONTEXT, (value) => runWslpath(value, { command: failing }));
  expect(fallback).toBe(`${MOUNT_ROOT}d/projects/foo`);
});

test("wslpath that ignores SIGTERM returns null at the default deadline", async () => {
  const command = path.join(SANDBOX, "wslpath-ignore-term");
  // The ignored signal survives exec, and the fixture owns only one process.
  fs.writeFileSync(command, "#!/bin/sh\ntrap '' TERM; exec sleep 4\n", { mode: 0o755 });

  const started = performance.now();
  expect(await runWslpath("D:\\x", { command })).toBeNull();
  const elapsed = performance.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(1300);
  expect(elapsed).toBeLessThan(3000);
});
