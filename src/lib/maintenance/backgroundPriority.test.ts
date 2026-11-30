import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BACKGROUND_NICE, backgroundCommand, MAINTENANCE_SLICE, probeMaintenanceScope } from "./backgroundPriority";

const everything = () => true;

test("a Linux launch is niced and put at the lowest best-effort IO level", () => {
  expect(backgroundCommand("/runtime/bun", ["worker.ts"], { platform: "linux", exists: everything, scope: null })).toEqual({
    command: "/usr/bin/ionice",
    args: ["-t", "-c", "2", "-n", "7", "/usr/bin/nice", "-n", String(BACKGROUND_NICE), "/runtime/bun", "worker.ts"],
  });
  expect(backgroundCommand("/runtime/bun", ["worker.ts"], { platform: "linux", exists: () => false, scope: null }))
    .toEqual({ command: "/runtime/bun", args: ["worker.ts"] });
});

test("with a user manager the launch also leaves the Viewer's cgroup for the low-weight maintenance slice", () => {
  const { command, args } = backgroundCommand("/runtime/bun", ["worker.ts"], { platform: "linux", exists: everything, scope: { systemdVersion: 255 } });
  expect(command).toBe("systemd-run");
  expect(args).toEqual(expect.arrayContaining(["--user", "--scope", `--slice=${MAINTENANCE_SLICE}`, "-p", "CPUWeight=10", "IOWeight=10"]));
  expect(args.slice(args.indexOf("--") + 1)).toEqual(
    ["/usr/bin/ionice", "-t", "-c", "2", "-n", "7", "/usr/bin/nice", "-n", "10", "/runtime/bun", "worker.ts"]);
});

test("macOS is niced and Windows keeps its command", () => {
  expect(backgroundCommand("bun", ["w.js"], { platform: "darwin", exists: everything, scope: { systemdVersion: 255 } }))
    .toEqual({ command: "/usr/bin/nice", args: ["-n", "10", "bun", "w.js"] });
  expect(backgroundCommand("bun.exe", ["w.js"], { platform: "win32", exists: everything })).toEqual({ command: "bun.exe", args: ["w.js"] });
});

test("the scope is offered only where the user manager starts one", async () => {
  const calls: string[][] = [];
  const runner = async (command: string, args: string[]) => { calls.push([command, ...args]); return "systemd 255 (255.1)\n"; };
  expect(await probeMaintenanceScope({}, { platform: "linux", container: false, runner })).toEqual({ systemdVersion: 255 });
  expect(calls[1]).toEqual(expect.arrayContaining(["systemd-run", `--slice=${MAINTENANCE_SLICE}`, "/bin/true"]));
  expect(await probeMaintenanceScope({}, { platform: "linux", container: true, runner })).toBeNull();
  expect(await probeMaintenanceScope({}, { platform: "darwin", container: false, runner })).toBeNull();
  expect(await probeMaintenanceScope({ DELEGATUS_AGENT_CPU: "off" }, { platform: "linux", container: false, runner })).toBeNull();
  expect(await probeMaintenanceScope({}, { platform: "linux", container: false,
    runner: async (_command, args) => { if (args.includes("--version")) return "systemd 255"; throw new Error("no user manager"); } })).toBeNull();
});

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
      const { command, args } = backgroundCommand(process.execPath, [script], { scope: null });
      const run = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      expect(code, err).toBe(0);
      const expected = os.getPriority() + BACKGROUND_NICE;
      expect(JSON.parse(out)).toEqual({ nice: expected, child: ["best-effort: prio 7", String(expected)] });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
