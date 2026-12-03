import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";

import { BACKGROUND_NICE, backgroundCommand, MAINTENANCE_SLICE, MAINTENANCE_UNIT_PREFIX } from "./backgroundPriority";

const everything = () => true;

test("a Linux launch is niced and put at the lowest best-effort IO level", () => {
  expect(backgroundCommand("/runtime/bun", ["worker.ts"], { platform: "linux", exists: everything, placement: "off" })).toEqual({
    command: "/usr/bin/ionice",
    args: ["-t", "-c", "2", "-n", "7", "/usr/bin/nice", "-n", String(BACKGROUND_NICE), "/runtime/bun", "worker.ts"],
  });
  expect(backgroundCommand("/runtime/bun", ["worker.ts"], { platform: "linux", exists: () => false, placement: "off" }))
    .toEqual({ command: "/runtime/bun", args: ["worker.ts"] });
});

test("a production Linux launch first places its own process, then runs niced under the given limit", () => {
  const { command, args } = backgroundCommand("/runtime/bun", ["worker.ts"], { platform: "linux", exists: file => file !== "/.dockerenv",
    env: {}, cgroup: () => "0::/system.slice/delegatus.service\n", memoryMaxBytes: 512 * 1024 ** 2 });
  expect(command).toBe("/bin/sh");
  expect(args[0]).toBe("-c");
  expect(args.slice(2, 4)).toEqual(["delegatus-maintenance", "auto-host"]);
  expect(args[4]).toStartWith(MAINTENANCE_UNIT_PREFIX);
  expect(args[5]).toBe(String(512 * 1024 ** 2));
  expect(args.slice(7)).toEqual(["/usr/bin/ionice", "-t", "-c", "2", "-n", "7", "/usr/bin/nice", "-n", "10", "/runtime/bun", "worker.ts"]);
  expect(MAINTENANCE_SLICE).not.toContain("-");
});

test("the placement follows the install: a container enters its host, and opted-out, nested and test launches stay", () => {
  const mode = (env: Record<string, string>, container: boolean, cgroup = "0::/x\n") => {
    const launch = backgroundCommand("bun", [], { platform: "linux", exists: file => file !== "/.dockerenv" || container, env, cgroup: () => cgroup });
    return launch.command === "/bin/sh" ? launch.args[3] : "unplaced";
  };
  expect(mode({}, false)).toBe("auto-host");
  expect(mode({ LLV_DOCKER_NSENTER_SHIMS: "1" }, true)).toBe("container");
  // A container without the host shims keeps its own cgroup.
  expect(mode({}, true)).toBe("unplaced");
  expect(mode({ DELEGATUS_AGENT_CPU: "off" }, false)).toBe("unplaced");
  expect(mode({ NODE_ENV: "test" }, false)).toBe("unplaced");
  // What a placed helper starts is born in its scope.
  expect(mode({}, false, `0::/user.slice/${MAINTENANCE_UNIT_PREFIX}abc.scope\n`)).toBe("unplaced");
});

for (const { scenario, container, settings } of [
  { scenario: "CPU placement is off", container: false, settings: { DELEGATUS_AGENT_CPU: "off" } },
  { scenario: "Docker has no host shims", container: true, settings: {} },
  { scenario: "the host has no user manager", container: false, settings: {} },
]) test.skipIf(process.platform !== "linux")(`a capped Linux helper runs when ${scenario}`, () => {
  const env: NodeJS.ProcessEnv = { ...settings, NODE_ENV: "production" };
  const { command, args } = backgroundCommand(process.execPath, ["-e", 'console.log("started")'], {
    env,
    cgroup: () => "0::/system.slice/delegatus.service\n",
    exists: file => file === "/.dockerenv" ? container : ["/usr/bin/nice", "/usr/bin/ionice"].includes(file) && fs.existsSync(file),
    memoryMaxBytes: 64 * 1024 ** 2,
  });
  expect(command).not.toBe("/bin/sh");
  const run = spawnSync(command, args, { env, encoding: "utf8", timeout: 20_000 });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.trim()).toBe("started");
}, 25_000);

for (const bus of ["absent", "unreachable"]) test.skipIf(process.platform !== "linux")(
  `a capped helper runs with a manager cgroup and an ${bus} bus in its private runtime directory`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-no-session-bus-"));
    const uid = process.getuid!();
    try {
      if (bus === "unreachable") fs.writeFileSync(path.join(root, "bus"), "");
      const env: NodeJS.ProcessEnv = { NODE_ENV: "production", XDG_RUNTIME_DIR: root };
      const { command, args } = backgroundCommand(process.execPath, ["-e", 'console.log("started")'], {
        env,
        cgroup: () => "0::/system.slice/delegatus.service\n",
        exists: file => file === `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service`
          || (file !== "/.dockerenv" && fs.existsSync(file)),
        memoryMaxBytes: 64 * 1024 ** 2,
      });
      const run = spawnSync(command, args, { env, encoding: "utf8", timeout: 20_000 });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe("started");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 25_000);

test.skipIf(process.platform !== "linux")("a capped helper keeps its starter's cgroup when the session bus has no systemd owner", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-bus-without-manager-"));
  try {
    fs.writeFileSync(path.join(root, "busctl"), `#!/bin/sh
case "$7:$8:$9" in
  GetId::) printf 's "private-bus"\\n' ;;
  GetNameOwner:s:org.freedesktop.systemd1) echo 'Name has no owner' >&2; exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { NODE_ENV: "production", PATH: `${root}:${process.env.PATH}`,
      XDG_RUNTIME_DIR: root, DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(root, "bus")}` };
    const cgroup = () => fs.readFileSync("/proc/self/cgroup", "utf8");
    const { command, args } = backgroundCommand("/bin/cat", ["/proc/self/cgroup"], {
      env, cgroup, exists: file => file !== "/.dockerenv" && fs.existsSync(file), memoryMaxBytes: 64 * 1024 ** 2,
    });
    const run = spawnSync(command, args, { env, encoding: "utf8", timeout: 20_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(cgroup());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 25_000);

test("macOS is niced and Windows keeps its command", () => {
  expect(backgroundCommand("bun", ["w.js"], { platform: "darwin", exists: everything }))
    .toEqual({ command: "/usr/bin/nice", args: ["-n", "10", "bun", "w.js"] });
  expect(backgroundCommand("bun.exe", ["w.js"], { platform: "win32", exists: everything })).toEqual({ command: "bun.exe", args: ["w.js"] });
});

test.skipIf(process.platform !== "linux")("a placement the manager refuses still runs the command with its input and lease intact", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-placement-"));
  const bin = path.join(root, "bin"); fs.mkdirSync(bin);
  // A manager that answers nothing but an error.
  fs.writeFileSync(path.join(bin, "busctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  try {
    const { command, args } = backgroundCommand("/bin/sh", ["-c", "cat; cat <&3"], { placement: "host" });
    const run = spawn(command, args, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    run.stdin!.end("lease;"); (run.stdio[3] as Writable).end("input");
    let out = "", err = "";
    run.stdout!.on("data", chunk => { out += chunk; }); run.stderr!.on("data", chunk => { err += chunk; });
    expect(await new Promise<number | null>(resolve => run.once("close", resolve))).toBe(0);
    expect(out).toBe("lease;input");
    expect(err).toContain("no systemd scope for this launch");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const placement of ["host", "auto"] as const) for (const managerExit of [1, 0]) test.skipIf(process.platform !== "linux")(
  `unverified ${placement} placement (manager exit ${managerExit}) cannot start a capped worker's allocation burst between samples`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-placement-burst-"));
  const marker = path.join(root, "entered");
  try {
    fs.writeFileSync(path.join(root, "busctl"), `#!/bin/sh
[ "$7:$8:$9" = GetNameOwner:s:org.freedesktop.systemd1 ] && exit 0
exit ${managerExit}
`, { mode: 0o755 });
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "entered");
      const burst = Buffer.alloc(128 * 1024 * 1024, 1);
      process.stdout.write(String(burst[burst.length - 1]));`;
    const env = { ...process.env, NODE_ENV: "production", PATH: `${root}:${process.env.PATH}`,
      DELEGATUS_AGENT_CPU: "auto", XDG_RUNTIME_DIR: root, DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(root, "custom-bus")}` };
    const { command, args } = backgroundCommand(process.execPath, ["-e", script], { placement, env,
      cgroup: () => "0::/system.slice/delegatus.service\n",
      exists: file => file !== "/.dockerenv" && fs.existsSync(file),
      memoryMaxBytes: 64 * 1024 ** 2,
    });
    const run = Bun.spawn([command, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect(code).toBe(78);
    expect(out).toBe("");
    expect(err).toContain("verified maintenance memory limit");
    expect(fs.existsSync(marker)).toBeFalse();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 20_000);

/* The kernel's own answer, on a machine whose user manager places processes. */
const manager = process.platform === "linux" && (() => {
  const probe = backgroundCommand("/bin/sh", ["-c", "cat /proc/self/cgroup"], { placement: "host" });
  const run = spawnSync(probe.command, probe.args, { encoding: "utf8", timeout: 20_000 });
  return run.status === 0 && run.stdout.includes(MAINTENANCE_UNIT_PREFIX);
})();

/** The cgroup files of the scope the calling process runs in. */
const SCOPE_REPORT = `
  const fs = require("node:fs"), os = require("node:os");
  const group = fs.readFileSync("/proc/self/cgroup", "utf8").trim().slice(3);
  const read = file => fs.readFileSync("/sys/fs/cgroup" + file, "utf8").trim();
  const slice = group.slice(0, group.lastIndexOf("/"));
  const own = process.argv[1] ?? "";
  console.log(JSON.stringify({ group, nice: os.getPriority(), sliceWeight: read(slice + "/cpu.weight"),
    memoryMax: read(group + "/memory.max"), swapMax: read(group + "/memory.swap.max"), own }));`;

async function placed(script: string, memoryMaxBytes: number) {
  const { command, args } = backgroundCommand(process.execPath, ["-e", script], { placement: "host", memoryMaxBytes });
  const run = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { out: out.trim(), err, code, signal: run.signalCode };
}

test.skipIf(!manager)("the kernel holds the placed process outside the caller's cgroup, at the slice's weight and the memory limit", async () => {
  const { out, err, code } = await placed(SCOPE_REPORT, 384 * 1024 ** 2);
  expect(code, err).toBe(0);
  const report = JSON.parse(out);
  expect(report.group).toContain(`/${MAINTENANCE_SLICE}/${MAINTENANCE_UNIT_PREFIX}`);
  expect(fs.readFileSync("/proc/self/cgroup", "utf8")).not.toContain(MAINTENANCE_SLICE);
  expect(report).toMatchObject({ sliceWeight: "10", memoryMax: String(384 * 1024 ** 2), swapMax: "0", nice: 10 });
}, 30_000);

/* Allocates far past the limit at once and frees it: nothing a sampler reads. */
const BURST = `Buffer.alloc(600 * 1024 * 1024, 1); console.log("burst survived");`;

test.skipIf(!manager)("the kernel ends a burst above the limit, in the process and in a descendant", async () => {
  const own = await placed(BURST, 200 * 1024 ** 2);
  expect(own.signal).toBe("SIGKILL");
  expect(own.out).toBe("");
  const descendant = await placed(`
    const { spawnSync } = require("node:child_process");
    const child = spawnSync(process.execPath, ["-e", ${JSON.stringify(BURST)}], { encoding: "utf8" });
    console.log(JSON.stringify({ signal: child.signal, out: child.stdout }));`, 200 * 1024 ** 2);
  expect(descendant.code, descendant.err).toBe(0);
  expect(JSON.parse(descendant.out)).toEqual({ signal: "SIGKILL", out: "" });
}, 60_000);

test.skipIf(process.platform !== "linux" || !fs.existsSync("/usr/bin/ionice") || os.getPriority() > 9)(
  "the kernel runs the wrapped process and its child below the caller's priority", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-priority-"));
    const script = path.join(root, "probe.ts");
    fs.writeFileSync(script, `
      import os from "node:os";
      import { execFileSync } from "node:child_process";
      const child = execFileSync("/bin/sh", ["-c", "ionice -p $$; nice"]).toString().trim().split("\\n");
      console.log(JSON.stringify({ nice: os.getPriority(), child }));
    `);
    try {
      const { command, args } = backgroundCommand(process.execPath, [script], { placement: "off" });
      const run = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      expect(code, err).toBe(0);
      const expected = os.getPriority() + BACKGROUND_NICE;
      expect(JSON.parse(out)).toEqual({ nice: expected, child: ["best-effort: prio 7", String(expected)] });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
