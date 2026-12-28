import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, readdirSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loginServiceHost, renderLoginService, runServiceCommand, serviceEnvironment, SERVICE_MARKER } from "./login-service.mjs";
import { cliRuntimeHostConfig } from "./server-runtime.mjs";
import { consumeRestartIntent, restartIntentFile, stopKeepsAgents } from "./restart-intent.mjs";
import { managerConfigHome, serviceCommand } from "./service-manager.mjs";
import { currentBootEpoch, readStartIdentity } from "./self-update-supervisor.mjs";
import { detectWsl, detectWslKind } from "./wsl-environment.mjs";
import { keepaliveScript } from "./wsl-service.mjs";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(platform: "linux" | "darwin" = "linux") {
  const base = mkdtempSync(path.join(tmpdir(), "login-service-")); roots.push(base);
  const root = path.join(base, "global package % <&");
  const home = path.join(base, "home");
  const managerConfig = path.join(base, "manager-config");
  mkdirSync(path.join(root, "dist", "standalone"), { recursive: true });
  mkdirSync(home);
  writeFileSync(path.join(root, "dist", "standalone", "server.js"), "");
  writeFileSync(path.join(root, "dist", "runtime-host.mjs"), "");
  const file = platform === "linux" ? path.join(managerConfig, "systemd/user/delegatus.service") : path.join(home, "Library/LaunchAgents/org.delegatus.server.plist");
  const calls: string[][] = [], output: string[] = [];
  const manager = { load: "not-found", enabled: "disabled", active: "inactive", fragment: "", graphical: true, loaded: false, disabled: false, environment: `XDG_CONFIG_HOME=${managerConfig}\n`, fail: "", priority: new Map<string, { cpu: string; io: string; file: string }>() };
  const host: ReturnType<typeof loginServiceHost> = {
    ...loginServiceHost(), platform, uid: 501, home, accountHome: home, container: false,
    wsl: host => detectWslKind({ ...host, exists: () => false, read: () => "" }),
    temp: path.join(base, "tmp"), bun: process.execPath,
    env: { PATH: path.dirname(process.execPath), XDG_CONFIG_HOME: path.join(home, "shell-config"), XDG_CACHE_HOME: path.join(home, "cache"), LLV_LANG: "en", NODE_ENV: "test" },
    live: () => false, portFree: async () => true,
    run: async (command, args) => {
      expect(command).toBe(platform === "linux" ? "systemctl" : "launchctl");
      calls.push(args);
      if (args.includes(manager.fail)) return { code: 1, stdout: "", stderr: "denied" };
      const cmd = platform === "linux" ? args[1] : args[0];
      let stdout = "";
      if (cmd === "show-environment") stdout = manager.environment;
      if (cmd === "show") {
        if (args.includes("--property=Version")) stdout = "Version=252\n";
        else {
          const unitName = args[2]!;
          const loaded = manager.priority.get(unitName);
          stdout = `LoadState=${manager.load}\nFragmentPath=${manager.fragment}\nUnitFileState=${manager.enabled}\nActiveState=${manager.active}\nNeedDaemonReload=no\n`;
          if (loaded) stdout += `DropInPaths=${loaded.file.replaceAll(" ", "\\x20")}\n${unitName === "delegatus.service" ? "Slice=delegatus.slice\n" : ""}CPUWeight=${loaded.cpu}\nIOWeight=${loaded.io}\n`;
        }
      }
      if (cmd === "print") return { code: args[1] === "gui/501" ? Number(!manager.graphical) : Number(!manager.loaded), stdout, stderr: "" };
      if (cmd === "list") stdout = manager.active === "active" ? '{ "PID" = 123; "LastExitStatus" = 0; }' : '{ "LastExitStatus" = 0; }';
      if (cmd === "print-disabled") stdout = `disabled services = {\n "org.delegatus.server" => ${manager.disabled}\n}\n`;
      if (cmd === "enable") { manager.enabled = "enabled"; manager.load = "loaded"; manager.fragment = file; manager.disabled = false; }
      if (cmd === "start") manager.active = "active";
      if (cmd === "reset-failed") manager.active = "inactive";
      if (cmd === "disable") { manager.enabled = "disabled"; manager.active = "inactive"; }
      if (cmd === "stop") manager.active = "inactive";
      if (cmd === "daemon-reload") {
        manager.priority.clear();
        const activeManagerConfig = managerConfigHome(manager.environment, path.join(home, ".config"));
        for (const unitName of ["delegatus.service", "delegatus-agents.slice"] as const) {
          const dropIn = path.join(activeManagerConfig, "systemd/user", `${unitName}.d/cpu.conf`);
          if (!existsSync(dropIn)) continue;
          const text = readFileSync(dropIn, "utf8");
          manager.priority.set(unitName, { cpu: /CPUWeight=(\d+)/.exec(text)?.[1] ?? "", io: /IOWeight=(\d+)/.exec(text)?.[1] ?? "", file: dropIn });
        }
        if (existsSync(file)) { manager.load = "loaded"; manager.fragment = file; }
        else { manager.load = "not-found"; manager.fragment = ""; }
      }
      if (cmd === "bootstrap" || cmd === "kickstart") {
        if (manager.disabled) return { code: 5, stdout: "", stderr: "disabled" };
        manager.loaded = true; manager.active = "active";
      }
      if (cmd === "bootout") { manager.loaded = false; manager.active = "inactive"; }
      return { code: 0, stdout, stderr: "" };
    },
  };
  const run = (args = ["install"]) => runServiceCommand(args, { root, host, log: line => output.push(line) });
  const mutations = () => calls.filter(args => !["show", "show-environment", "print", "print-disabled", "list"].includes(args[platform === "linux" ? 1 : 0]));
  return { base, root, home, host, file, manager, calls, output, run, mutations };
}

test.each(["linux", "darwin"] as const)("%s service stop asks its manager to stop the owned service and preserves its installation", async platform => {
  const f = fixture(platform);
  expect(await f.run()).toBe(0);
  const before = readFileSync(f.file, "utf8");
  f.calls.length = 0;
  expect(await f.run(["stop"])).toBe(0);
  expect(f.mutations()).toEqual(platform === "linux"
    ? [["--user", "stop", "delegatus.service"]] : [["bootout", "gui/501/org.delegatus.server"]]);
  expect(readFileSync(f.file, "utf8")).toBe(before);
  expect(f.manager.active).toBe("inactive");
});

function unitEnvironment(bytes: string) {
  return Object.fromEntries(bytes.split("\n").filter(line => line.startsWith("Environment=")).map(line => {
    const value = line.slice('Environment="'.length, -1).replaceAll("%%", "%").replaceAll("\\\\", "\\");
    const index = value.indexOf("="); return [value.slice(0, index), value.slice(index + 1)];
  }));
}

test("service commands refuse a checkout before launcher startup", async () => {
  const f = fixture();
  mkdirSync(path.join(f.root, "bin"));
  for (const name of readdirSync("bin").filter(name => name.endsWith(".mjs"))) copyFileSync(path.join("bin", name), path.join(f.root, "bin", name));
  writeFileSync(path.join(f.root, "package.json"), "{}");
  writeFileSync(path.join(f.root, ".git"), "gitdir: fixture");
  // Always exercise the checkout guard as an ordinary login user. The
  // actual CLI may refuse its root or container caller even earlier.
  expect(await f.run()).toBe(1);
  expect(f.output.join("\n")).toContain("checkout");
  expect(f.calls).toEqual([]);
  expect(existsSync(f.file)).toBe(false);
  const result = spawnSync(process.execPath, [path.join(f.root, "bin/cli.mjs"), "service", "install"], {
    env: { ...process.env, LLV_LANG: "en" }, encoding: "utf8",
  });
  expect(result.status).toBe(1);
  const caller = loginServiceHost();
  expect(result.stdout + result.stderr).toContain(caller.uid === 0 ? "without sudo" : caller.container ? "container's restart policy" : "checkout");
  expect(result.stdout + result.stderr).not.toContain("Unknown option");
});

for (const wsl of [false, true]) test.skipIf(process.platform !== "linux" || process.getuid?.() === 0 || (!wsl && detectWsl(process)))(`packaged CLI on ${wsl ? "WSL" : "Linux"} installs and removes through persistent manager stubs in separate processes`, () => {
  const f = fixture();
  mkdirSync(path.join(f.root, "bin"));
  for (const name of readdirSync("bin").filter(name => name.endsWith(".mjs"))) copyFileSync(path.join("bin", name), path.join(f.root, "bin", name));
  writeFileSync(path.join(f.root, "package.json"), '{"name":"delegatus-cli"}');
  writeFileSync(path.join(f.root, "bin/launcher-credentials.mjs"), 'throw new Error("custody must not be entered");');
  const commands = path.join(f.base, "commands"); mkdirSync(commands);
  const state = path.join(f.base, "manager.json"), callFile = path.join(f.base, "calls.jsonl");
  writeFileSync(path.join(commands, "systemctl"), `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(state)}, calls = ${JSON.stringify(callFile)};
const config = ${JSON.stringify(path.dirname(path.dirname(path.dirname(f.file))))};
const args = process.argv.slice(2), command = args[1];
fs.appendFileSync(calls, JSON.stringify(args) + "\\n");
let value = { LoadState: "not-found", FragmentPath: "", ActiveState: "inactive", UnitFileState: "disabled" };
if (fs.existsSync(file)) value = JSON.parse(fs.readFileSync(file, "utf8"));
if (command === "show-environment") console.log("XDG_CONFIG_HOME=" + config);
if (command === "show") {
  if (args.includes("--property=Version")) console.log("Version=252");
  else {
    const unit = args[2], loaded = value.priority?.[unit];
    let output = Object.entries(value).filter(([key]) => key !== "priority").map(([k,v]) => k + "=" + v).join("\\n");
    if (loaded) output += "\\nDropInPaths=" + loaded.file + (unit === "delegatus.service" ? "\\nSlice=delegatus.slice" : "") + "\\nCPUWeight=" + loaded.cpu + "\\nIOWeight=" + loaded.io;
    console.log(output);
  }
}
if (command === "enable") Object.assign(value, { LoadState: "loaded", FragmentPath: ${JSON.stringify(f.file)}, UnitFileState: "enabled" });
if (command === "start") value.ActiveState = "active";
if (command === "disable") Object.assign(value, { ActiveState: "inactive", UnitFileState: "disabled" });
if (command === "daemon-reload") {
  value.priority = {};
  for (const unit of ["delegatus.service", "delegatus-agents.slice"]) {
    const dropin = config + "/systemd/user/" + unit + ".d/cpu.conf";
    if (!fs.existsSync(dropin)) continue;
    const text = fs.readFileSync(dropin, "utf8");
    value.priority[unit] = { file: dropin, cpu: /^CPUWeight=(\\d+)/m.exec(text)?.[1], io: /^IOWeight=(\\d+)/m.exec(text)?.[1] };
  }
  if (!fs.existsSync(${JSON.stringify(f.file)})) value.LoadState = "not-found";
}
fs.writeFileSync(file, JSON.stringify(value));
`, { mode: 0o755 });
  const lifetime = path.join(f.base, "lifetime.json");
  if (wsl) {
    const stub = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const file = ${JSON.stringify(lifetime)};
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { linger: false, task: null, enabled: 0, registered: 0, repaired: 0, removed: 0 };
const args = process.argv.slice(2);
if (path.basename(process.argv[1]) === "loginctl") {
  if (args[0] !== "--no-ask-password" || args[2] !== String(process.getuid())) process.exit(2);
  if (args[1] === "show-user") console.log(state.linger ? "yes" : "no");
  else if (args[1] === "enable-linger") { state.linger = true; state.enabled++; }
  else process.exit(2);
} else {
  if (args[3] !== "-EncodedCommand") process.exit(2);
  const script = Buffer.from(args[4], "base64").toString("utf16le");
  if (!script.includes("$distro = 'Ubuntu'")) process.exit(2);
  if (script.includes("Unregister-ScheduledTask")) {
    if (state.task) { state.task = null; state.removed++; console.log("removed"); }
    else console.log("absent");
  } else if (script.includes("Register-ScheduledTask")) {
    if (!state.task) {
      state.task = { logonEnabled: true, state: "Running" };
      state.registered++;
    } else if (!state.task.logonEnabled && script.includes("$trigger.Enabled") && script.includes("Set-ScheduledTask @definition")) {
      state.task.logonEnabled = true;
      state.repaired++;
    }
    console.log("ready");
  } else process.exit(2);
}
fs.writeFileSync(file, JSON.stringify(state));
`;
    for (const name of ["loginctl", "powershell.exe"]) writeFileSync(path.join(commands, name), stub, { mode: 0o755 });
  }
  const runtime = path.join(f.base, "runtime"); mkdirSync(runtime, { mode: 0o700 });
  const env = { ...f.host.env, HOME: f.home, PATH: `${commands}:${f.host.env.PATH}:/usr/bin:/bin`, LLV_STATE_DIR: path.join(f.home, "state"), TMPDIR: path.join(f.base, "ephemeral"), XDG_RUNTIME_DIR: runtime, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  mkdirSync(env.TMPDIR);
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(listener.port);
  void listener.stop(true);
  const command = (action: string) => spawnSync(process.execPath, [
    path.join(f.root, "bin/cli.mjs"), "service", action, ...(action === "install" ? ["--port", port] : []),
  ], { env: { ...env, WSL_DISTRO_NAME: wsl ? "Ubuntu" : "" }, encoding: "utf8", timeout: 10000 });
  const installed = command("install");
  expect(installed).toMatchObject({ status: 0, stderr: "" });
  expect(installed.stdout.match(/^Service file:/gm)).toHaveLength(1);
  if (wsl) {
    expect(installed.stdout).toContain("Windows keepalive task is running");
    expect(JSON.parse(readFileSync(lifetime, "utf8")).task).toEqual({ logonEnabled: true, state: "Running" });
  }
  const first = readFileSync(callFile, "utf8").trim().split("\n").length;
  const reinstalled = command("install");
  expect(reinstalled.status).toBe(0);
  if (wsl) expect(reinstalled.stdout).toContain("Windows keepalive task is running");
  const later = readFileSync(callFile, "utf8").trim().split("\n").slice(first).map(line => JSON.parse(line)[1]);
  expect(later).toEqual(["show", "show-environment", "show", "show", "show", ...(wsl ? ["show"] : [])]);
  if (wsl) {
    const state = JSON.parse(readFileSync(lifetime, "utf8"));
    expect(state).toMatchObject({ registered: 1, repaired: 0 });
    state.task.logonEnabled = false;
    writeFileSync(lifetime, JSON.stringify(state));
    expect(command("install").status).toBe(0);
    expect(JSON.parse(readFileSync(lifetime, "utf8"))).toMatchObject({
      registered: 1, repaired: 1, task: { logonEnabled: true, state: "Running" },
    });
  }
  expect(command(wsl ? "uninstall" : "remove").status).toBe(0); expect(existsSync(f.file)).toBe(false);
  expect(command("remove").stdout).toContain("Not installed");
  if (wsl) {
    expect(JSON.parse(readFileSync(lifetime, "utf8"))).toEqual({ linger: true, task: null, enabled: 1, registered: 1, repaired: 1, removed: 1 });
  }
});

test("WSL install returns incomplete with both fixes and can retry after those prerequisites are met", async () => {
  const f = fixture();
  f.host.env.WSL_DISTRO_NAME = "Ubuntu Dev";
  const systemctl = f.host.run;
  const attempts: string[] = [];
  let linger = "no";
  let interop = false;
  f.host.run = async (command, args, options) => {
    if (command === "systemctl") return systemctl(command, args, options);
    if (command === "loginctl") {
      expect(args[0]).toBe("--no-ask-password");
      if (args[1] === "enable-linger") return { code: 1, stdout: "", stderr: "denied" };
      return { code: 0, stdout: linger, stderr: "" };
    }
    expect(command).toBe("powershell.exe");
    attempts.push(Buffer.from(args.at(-1)!, "base64").toString("utf16le"));
    if (!interop) throw Object.assign(new Error("interop unavailable"), { code: "ENOENT" });
    return { code: 0, stdout: "ready", stderr: "" };
  };
  expect(await f.run()).toBe(1);
  expect(f.output.join("\n")).toContain('sudo loginctl enable-linger "$(id -un)"');
  expect(f.output.join("\n")).toContain("verification is incomplete");
  expect(f.output).toContain(attempts[0]);
  expect(f.output.join("\n")).not.toContain("Already installed.");
  expect(existsSync(f.file)).toBe(true);

  linger = "yes";
  f.output.length = 0;
  expect(await f.run()).toBe(1);
  const manual = f.output.join("\n");
  expect(manual).toContain("Running in Task Scheduler Library");
  expect(manual).toContain("systemctl --user is-active delegatus.service");
  expect(manual).toContain("CLI verification requires powershell.exe to work from WSL and WSL_DISTRO_NAME to be set");
  expect(manual).not.toContain("rerun delegatus service install");
  expect(manual).not.toContain("The task starts again at Windows sign-in");

  interop = true;
  expect(await f.run()).toBe(0);
  expect(f.output.join("\n")).toContain("Windows keepalive task is running");
  expect(f.mutations().filter(args => args[1] === "start")).toHaveLength(1);
});

for (const distro of ["", "Ubuntu"]) test(`WSL 1 install gives conversion guidance with distro environment ${distro ? "set" : "empty"}`, async () => {
  const f = fixture();
  f.host.env.WSL_DISTRO_NAME = distro;
  f.host.wsl = host => detectWslKind({ ...host, exists: () => false, read: () => "Linux version 4.4.0-19041-Microsoft (build)" });
  expect(await f.run()).toBe(1);
  expect(f.calls).toEqual([]);
  expect(existsSync(f.file)).toBe(false);
  expect(f.output.join("\n")).toContain("wsl.exe --set-version <distro> 2");
});

for (const conflict of ["launcher", "busy port", "launcher during probe"]) test(`WSL install needs a handoff for a ${conflict}`, async () => {
  const f = fixture();
  f.host.env.WSL_DISTRO_NAME = "Ubuntu";
  let live = conflict === "launcher";
  f.host.live = () => live;
  f.host.portFree = async () => {
    live = conflict === "launcher during probe";
    return conflict !== "busy port";
  };
  const systemctl = f.host.run;
  f.host.run = async (command, args, options) => command === "systemctl"
    ? systemctl(command, args, options)
    : { code: 0, stdout: command === "loginctl" ? "yes" : "ready", stderr: "" };

  expect(await f.run()).toBe(1);
  expect(f.mutations().map(args => args[1])).toEqual(["daemon-reload", "enable"]);
  expect(f.manager.active).toBe("inactive");
  expect(f.output.join("\n")).toContain(conflict === "busy port" ? "Free the port" : "delegatus stop --all");
  expect(f.output.join("\n")).not.toContain("Windows keepalive task is running");

  f.host.live = () => false;
  f.host.portFree = async () => true;
  expect(await f.run()).toBe(0);
  expect(f.manager.active).toBe("active");
});

test("WSL install refuses success if the service exits while the Windows task is starting", async () => {
  const f = fixture();
  f.host.env.WSL_DISTRO_NAME = "Ubuntu";
  const systemctl = f.host.run;
  f.host.run = async (command, args, options) => {
    if (command === "systemctl") return systemctl(command, args, options);
    if (command === "loginctl") return { code: 0, stdout: "yes", stderr: "" };
    expect(f.manager.active).toBe("active");
    f.manager.active = "inactive";
    return { code: 0, stdout: "ready", stderr: "" };
  };
  expect(await f.run()).toBe(1);
  expect(f.output.join("\n")).toContain("journalctl --user -u delegatus.service");
  expect(f.output.join("\n")).not.toContain("Windows keepalive task is running");
});

for (const fail of ["--property=Version", "disable"]) test(`WSL uninstall handles Windows cleanup when Linux fails at ${fail}`, async () => {
  const f = fixture();
  f.host.env.WSL_DISTRO_NAME = "Ubuntu";
  const systemctl = f.host.run;
  const remove = keepaliveScript("remove", "Ubuntu", f.host.uid);
  let task = false;
  let removals = 0;
  f.host.run = async (command, args, options) => {
    if (command === "systemctl") return systemctl(command, args, options);
    if (command === "loginctl") return { code: 0, stdout: "yes", stderr: "" };
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    if (script === remove) {
      if (task) removals++;
      const stdout = task ? "removed" : "absent";
      task = false;
      return { code: 0, stdout, stderr: "" };
    }
    task = true;
    return { code: 0, stdout: "ready", stderr: "" };
  };
  expect(await f.run()).toBe(0);
  f.output.length = 0;
  f.manager.fail = fail;
  expect(await f.run(["uninstall"])).toBe(1);
  expect(existsSync(f.file)).toBe(true);
  expect(f.output.join("\n")).toContain("Linux service cleanup is unfinished");
  if (fail === "--property=Version") expect(f.output).toContain(remove);
  else expect(f.output.join("\n")).toContain("Removed the Windows keepalive task.");
  expect(task).toBe(fail === "--property=Version");

  f.manager.fail = "";
  expect(await f.run(["uninstall"])).toBe(0);
  expect(existsSync(f.file)).toBe(false);
  expect(task).toBe(false);
  expect(removals).toBe(1);
});

test("WSL uninstall can retry a Windows cleanup after the Linux unit has been removed", async () => {
  const f = fixture();
  expect(await f.run()).toBe(0);
  f.host.env.WSL_DISTRO_NAME = "Ubuntu";
  const systemctl = f.host.run;
  let interop = false;
  let task = true;
  f.host.run = async (command, args, options) => {
    if (command === "systemctl") return systemctl(command, args, options);
    expect(command).toBe("powershell.exe");
    expect(Buffer.from(args.at(-1)!, "base64").toString("utf16le")).toContain("Unregister-ScheduledTask -InputObject $task");
    if (!interop) return { code: 1, stdout: "", stderr: "interop unavailable" };
    const stdout = task ? "removed" : "absent";
    task = false;
    return { code: 0, stdout, stderr: "" };
  };
  expect(await f.run(["uninstall"])).toBe(1);
  expect(existsSync(f.file)).toBe(false);
  expect(task).toBe(true);
  expect(f.output.join("\n")).toContain("Could not remove the WSL keepalive automatically.");
  interop = true;
  expect(await f.run(["uninstall"])).toBe(0);
  expect(task).toBe(false);
  expect(await f.run(["uninstall"])).toBe(0);
});

test.skipIf(process.platform === "win32")("WSL uninstall can retry after a concurrent install settles", async () => {
  const f = fixture();
  f.host.env.WSL_DISTRO_NAME = "Ubuntu";
  const systemctl = f.host.run;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let task = false;
  f.host.run = async (command, args, options) => {
    if (command === "systemctl") return systemctl(command, args, options);
    if (command === "loginctl") return { code: 0, stdout: "yes", stderr: "" };
    expect(command).toBe("powershell.exe");
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    if (script.includes("Unregister-ScheduledTask")) {
      task = false;
      return { code: 0, stdout: "removed", stderr: "" };
    }
    entered.resolve();
    await release.promise;
    task = true;
    return { code: 0, stdout: "ready", stderr: "" };
  };
  const installing = f.run();
  try {
    await Promise.race([entered.promise, installing.then(() => { throw new Error("Install ended before Windows interop"); })]);
    expect(await f.run(["uninstall"])).toBe(1);
    expect(f.output.join("\n")).toContain("Another Delegatus service command is changing WSL settings.");
    expect(existsSync(f.file)).toBe(true);
  } finally {
    release.resolve();
    expect(await installing).toBe(0);
  }
  expect(task).toBe(true);
  expect(await f.run(["uninstall"])).toBe(0);
  expect(task).toBe(false);
  expect(existsSync(f.file)).toBe(false);
});

test("Linux install captures only settings, preserves state identity and is idempotent across invocations", async () => {
  const f = fixture();
  const privateValue = "private value stays in the installing process";
  for (const name of ["LLV_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) f.host.env[name] = privateValue;
  f.host.env.DO_NOT_TRACK = "1";
  expect(await f.run(["install", "--port", "9123"])).toBe(0);
  const bytes = readFileSync(f.file, "utf8"), stamp = lstatSync(f.file);
  expect(bytes).toContain('ExecStart="' + process.execPath + '" "' + path.join(f.root, "bin/cli.mjs").replaceAll("%", "%%") + '" "--no-open" "--port" "9123"');
  expect(bytes).toContain('Environment="DO_NOT_TRACK=1"');
  expect(bytes).not.toContain("private");
  expect(bytes).not.toContain("STATE_OWNER");
  expect(bytes).toContain("StartLimitIntervalSec=600\nStartLimitBurst=5");
  expect(bytes).toContain("KillMode=process\nTimeoutStopSec=120\nOOMPolicy=continue");
  expect(readFileSync(path.join(`${f.file}.d`, "cpu.conf"), "utf8")).toContain("IOWeight=1000");
  expect(readFileSync(path.join(path.dirname(f.file), "delegatus-agents.slice.d", "cpu.conf"), "utf8")).toContain("IOWeight=20");
  expect(f.mutations().map(args => args[1])).toEqual(["daemon-reload", "enable", "start"]);
  const serviceEnv = unitEnvironment(bytes);
  const service = cliRuntimeHostConfig(f.root, { env: serviceEnv, home: f.home });
  const manual = cliRuntimeHostConfig(f.root, { env: f.host.env, home: f.home });
  expect(service.stateDirectory).toBe(manual.stateDirectory);
  expect(service.installId).toBe(manual.installId);
  f.calls.length = 0;
  expect(await f.run(["install", "--port", "9123"])).toBe(0);
  expect(f.mutations()).toEqual([]);
  expect(lstatSync(f.file).mtimeMs).toBe(stamp.mtimeMs);
  expect(lstatSync(f.file).ino).toBe(stamp.ino);
  expect(f.output.join("\n")).toContain("Already installed");
  expect(f.output.join("\n")).toContain("Undo: delegatus service remove");
});

for (const platform of ["linux", "darwin"] as const) {
  for (const settings of ["defaults", "explicit", "alias", "legacy"] as const) test(`${platform} service pins ${settings} paths against conflicting manager variables through the CLI`, async () => {
    const f = fixture(platform);
    f.host.env = { PATH: path.dirname(process.execPath), NODE_ENV: "test" };
    if (settings === "explicit") {
      f.host.env.XDG_CONFIG_HOME = path.join(f.home, "custom-config");
      f.host.env.XDG_CACHE_HOME = path.join(f.home, "custom-cache");
      f.host.env.LLV_STATE_DIR = path.join(f.home, "custom-state");
    }
    if (settings === "alias") {
      f.host.env.LLV_STATE_DIR = path.join(f.home, "old-state");
      f.host.env.DELEGATUS_STATE_DIR = path.join(f.home, "chosen-state");
    }
    if (settings === "legacy") {
      mkdirSync(path.join(f.home, ".config/agent-log-viewer/state"), { recursive: true });
      mkdirSync(path.join(f.home, ".cache/agent-log-viewer"), { recursive: true });
    }
    const managerEnv = {
      HOME: f.home, XDG_CONFIG_HOME: path.dirname(path.dirname(path.dirname(f.file))),
      XDG_CACHE_HOME: path.join(f.base, "manager-cache"), LLV_STATE_DIR: path.join(f.base, "manager-state"),
      DELEGATUS_STATE_DIR: path.join(f.base, "manager-alias-state"),
    };
    f.manager.environment = Object.entries(managerEnv).map(([key, value]) => `${key}=${value}\n`).join("");
    expect(await f.run()).toBe(0);
    const bytes = readFileSync(f.file, "utf8");
    const env = platform === "linux" ? unitEnvironment(bytes) : JSON.parse(spawnSync("python3", ["-c", "import plistlib,sys,json; print(json.dumps(plistlib.load(sys.stdin.buffer)))"], { input: bytes, encoding: "utf8" }).stdout).EnvironmentVariables;
    mkdirSync(path.join(f.root, "bin"));
    for (const name of readdirSync("bin").filter(name => name.endsWith(".mjs"))) copyFileSync(path.join("bin", name), path.join(f.root, "bin", name));
    writeFileSync(path.join(f.root, "package.json"), '{"name":"delegatus-cli"}');
    // Execute the real CLI alias fold and path readers, then exit at custody
    // before any launcher, listener or service can start.
    writeFileSync(path.join(f.root, "bin/launcher-credentials.mjs"), `
import { homedir } from "node:os";
import { join } from "node:path";
import { cliRuntimeHostConfig } from "./server-runtime.mjs";
import { selfUpdatePaths } from "./self-update-supervisor.mjs";
export function restoreLauncherCredentials(root) {
  const config = cliRuntimeHostConfig(root);
  const paths = selfUpdatePaths({ ...config, cacheDirectory: process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache") });
  console.log(JSON.stringify({ config, paths }));
  process.exit(0);
}
`);
    const read = (environment: NodeJS.ProcessEnv) => {
      const child = spawnSync(process.execPath, [path.join(f.root, "bin/cli.mjs"), "--no-open"], { env: { ...environment, HOME: f.home }, encoding: "utf8", timeout: 10000 });
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(child.stdout);
    };
    const manual = read(f.host.env);
    const managed = read({ ...managerEnv, ...env });
    expect(managed).toEqual(manual);
    for (const name of ["LLV_STATE_DIR", "DELEGATUS_STATE_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) expect(path.isAbsolute(env[name])).toBe(true);
    expect(env.LLV_STATE_DIR).toBe(manual.config.stateDirectory);
    expect(env.DELEGATUS_STATE_DIR).toBe(manual.config.stateDirectory);
  });
}

for (const name of ["LLV_STATE_DIR", "DELEGATUS_STATE_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) test(`relative ${name} refuses before writing or contacting a manager`, async () => {
  const f = fixture(); f.host.env[name] = "relative/path";
  expect(await f.run()).toBe(1);
  expect(f.output.join("\n")).toContain("absolute paths");
  expect(f.calls).toEqual([]); expect(existsSync(f.file)).toBe(false);
});

test.each(["linux", "darwin"] as const)("%s refuses a configuration restart for another launcher", async platform => {
  const f = fixture(platform);
  expect(await f.run()).toBe(0);
  const config = cliRuntimeHostConfig(f.root, { env: f.host.env, home: f.home });
  const dir = path.join(config.stateDirectory, "self-update");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `launcher-${config.installId}.json`), JSON.stringify({ socket: config.socketPath,
    launcher: { pid: 999999, startIdentity: "stale", bootEpoch: "old" } }));
  f.calls.length = 0;
  expect(await f.run(["restart"])).toBe(1);
  expect(f.mutations()).toEqual([]);
  expect(readdirSync(dir)).toHaveLength(1);
});

for (const platform of ["linux", "darwin"] as const) for (const outcome of ["interrupted", "truncated", "refused"] as const) {
  test(`${platform} restart keeps its intent when the manager client is ${outcome}`, async () => {
    const f = fixture(platform);
    expect(await f.run()).toBe(0);
    f.manager.active = "active";
    const config = cliRuntimeHostConfig(f.root, { env: f.host.env, home: f.home });
    const dir = path.join(config.stateDirectory, "self-update");
    mkdirSync(dir, { recursive: true });
    const launcher = { pid: process.pid, startIdentity: readStartIdentity(process.pid), bootEpoch: currentBootEpoch() };
    const record = path.join(dir, `launcher-${config.installId}.json`);
    writeFileSync(record, JSON.stringify({ socket: config.socketPath, launcher }));
    const answer = f.host.run;
    const script = { interrupted: "echo submitted; kill -TERM $$", truncated: "head -c 70000 /dev/zero", refused: "exit 1" }[outcome];
    f.host.run = async (command, args, options) => {
      if (args.includes("restart") || args[0] === "bootout") return serviceCommand("/bin/sh", ["-c", script]);
      const result = await answer(command, args, options);
      return { ...result, stdout: args[0] === "list" ? `{ "PID" = ${process.pid}; }`
        : args.includes("delegatus.service") ? `${result.stdout}MainPID=${process.pid}\n` : result.stdout };
    };
    expect(await f.run(["restart"])).toBe(1);
    expect(consumeRestartIntent(restartIntentFile(record), launcher)?.reason).toBe(outcome === "refused" ? undefined : "configuration");
  });
}

test("macOS stop declares a full stop to the launcher launchd boots out", async () => {
  const f = fixture("darwin");
  expect(await f.run()).toBe(0);
  const config = cliRuntimeHostConfig(f.root, { env: f.host.env, home: f.home });
  const dir = path.join(config.stateDirectory, "self-update");
  mkdirSync(dir, { recursive: true });
  const launcher = { pid: process.pid, startIdentity: readStartIdentity(process.pid), bootEpoch: currentBootEpoch() };
  const record = path.join(dir, `launcher-${config.installId}.json`);
  writeFileSync(record, JSON.stringify({ socket: config.socketPath, launcher }));
  const answer = f.host.run;
  let kept: boolean | undefined;
  f.host.run = async (command, args, options) => {
    if (args[0] === "bootout") kept = stopKeepsAgents(restartIntentFile(record), launcher, { launchd: () => true }).keep;
    const result = await answer(command, args, options);
    return args[0] === "list" ? { ...result, stdout: `{ "PID" = ${process.pid}; }` } : result;
  };
  expect(await f.run(["stop"])).toBe(0);
  expect(kept).toBe(false);
  expect(f.output.join("\n")).not.toContain("stop --all");
});

test("changing a running service rewrites and reloads without restarting it", async () => {
  const f = fixture(); await f.run(); f.calls.length = 0;
  const bun = path.join(f.base, "new bun"); writeFileSync(bun, ""); f.host.bun = bun;
  expect(await f.run()).toBe(0);
  expect(f.mutations().map(args => args[1])).toEqual(["daemon-reload"]);
  expect(readFileSync(f.file, "utf8")).toContain(bun);
  expect(f.output.join("\n")).toContain("delegatus service restart");
});

test("Linux install refuses conflicting retained priority and confirms both loaded units on reinstall", async () => {
  const conflict = fixture();
  const dropIn = path.join(path.dirname(conflict.file), "delegatus.service.d/cpu.conf");
  mkdirSync(path.dirname(dropIn), { recursive: true });
  writeFileSync(dropIn, "[Service]\nSlice=delegatus.slice\nCPUAccounting=yes\nCPUWeight=300\nIOAccounting=yes\nIOWeight=300\n");
  expect(await conflict.run()).toBe(1);
  expect(conflict.output.join("\n")).toContain("retained CPU priority drop-in conflicts");
  expect(conflict.output.join("\n")).toContain("rerun `delegatus service install`");
  expect(conflict.mutations().map(args => args[1])).not.toContain("start");

  const correct = fixture();
  expect(await correct.run()).toBe(0);
  const cpu = path.join(path.dirname(correct.file), "delegatus-agents.slice.d/cpu.conf");
  expect(readFileSync(path.join(path.dirname(correct.file), "delegatus.service.d/cpu.conf"), "utf8")).toContain("CPUWeight=1000\n");
  expect(readFileSync(cpu, "utf8")).toContain("IOWeight=20\n");
  expect(correct.manager.priority.get("delegatus.service")).toMatchObject({ cpu: "1000", io: "1000" });
  expect(correct.manager.priority.get("delegatus-agents.slice")).toMatchObject({ cpu: "20", io: "20" });
  correct.calls.length = 0;
  expect(await correct.run()).toBe(0);
  expect(correct.manager.priority.get("delegatus.service")).toMatchObject({ cpu: "1000", io: "1000" });
  expect(correct.manager.priority.get("delegatus-agents.slice")).toMatchObject({ cpu: "20", io: "20" });
});

test("manager configuration uses its quoted XDG path or account home, independently of the shell", async () => {
  for (const configured of [true, false]) {
    const f = fixture(); const run = f.host.run;
    const config = configured ? path.join(f.base, "manager's config") : path.join(f.home, ".config");
    f.manager.environment = configured ? `XDG_CONFIG_HOME='${config.replaceAll("'", "'\\''")}'\n` : "";
    f.host.run = async (...args) => args[1].includes("show-environment")
      ? { code: 0, stdout: configured ? `XDG_CONFIG_HOME='${config.replaceAll("'", "'\\''")}'\n` : "", stderr: "" }
      : run(...args);
    expect(await f.run(), `${f.output.join("\n")} ${JSON.stringify([...f.manager.priority])}`).toBe(0);
    expect(existsSync(path.join(config, "systemd/user/delegatus.service"))).toBe(true);
    expect(existsSync(path.join(f.host.env.XDG_CONFIG_HOME!, "systemd/user/delegatus.service"))).toBe(false);
  }
});

test("unit rendering is byte stable and quotes systemd specifiers, dollars and backslashes", () => {
  expect(renderLoginService({ platform: "linux", bun: "/opt/bun", root: "/opt/global % $cash", port: 8898, home: "/fixture", env: { PATH: "/bin", LANG: "en_US.UTF-8" } })).toBe(
    `# ${SERVICE_MARKER}\n[Unit]\nDescription=Delegatus\nStartLimitIntervalSec=600\nStartLimitBurst=5\n\n[Service]\nType=simple\nExecStart="/opt/bun" "/opt/global %% $$cash/bin/cli.mjs" "--no-open" "--port" "8898"\nEnvironment="PATH=/bin"\nEnvironment="LANG=en_US.UTF-8"\nRestart=on-failure\nRestartSec=5\nKillMode=process\nTimeoutStopSec=120\nOOMPolicy=continue\nOOMScoreAdjust=100\n\n[Install]\nWantedBy=default.target\n`);
});

test("macOS writes a parseable user agent, bootstraps once and removes twice", async () => {
  const f = fixture("darwin");
  expect(await f.run()).toBe(0);
  const bytes = readFileSync(f.file, "utf8");
  expect(bytes).toContain("&lt;&amp;");
  const parsed = spawnSync("python3", ["-c", "import plistlib,sys,json; print(json.dumps(plistlib.load(sys.stdin.buffer)))"], { input: bytes, encoding: "utf8" });
  expect(parsed.status).toBe(0);
  const plist = JSON.parse(parsed.stdout);
  expect(plist.ProgramArguments).toEqual([process.execPath, path.join(f.root, "bin/cli.mjs"), "--no-open", "--port", "8898"]);
  expect(plist).toMatchObject({ Label: "org.delegatus.server", RunAtLoad: true, KeepAlive: { SuccessfulExit: false }, ExitTimeOut: 120, ProcessType: "Interactive" });
  expect(plist.EnvironmentVariables).toEqual(serviceEnvironment(f.host.env, f.home));
  f.calls.length = 0; await f.run(); expect(f.mutations()).toEqual([]);
  expect(await f.run(["remove"])).toBe(0); expect(existsSync(f.file)).toBe(false);
  expect(f.mutations().map(args => args[0])).toEqual(["bootout"]);
  f.calls.length = 0; expect(await f.run(["remove"])).toBe(0); expect(f.mutations()).toEqual([]);
});

test("Linux removal leaves drop-ins, and second removal changes nothing", async () => {
  const f = fixture(); await f.run(); writeFileSync(path.join(`${f.file}.d`, "limits.conf"), "custom");
  f.calls.length = 0;
  expect(await f.run(["remove"])).toBe(0); expect(existsSync(f.file)).toBe(false);
  expect(f.mutations().map(args => args[1])).toEqual(["disable", "daemon-reload", "reset-failed"]);
  expect(existsSync(`${f.file}.d`)).toBe(true);
  f.calls.length = 0; expect(await f.run(["remove"])).toBe(0); expect(f.mutations()).toEqual([]);
});

test("a live launcher or a busy port defers start, and another install resumes it", async () => {
  for (const collision of ["launcher", "port"]) {
    const f = fixture();
    f.host.live = () => collision === "launcher"; f.host.portFree = async () => collision !== "port";
    expect(await f.run()).toBe(0);
    expect(f.mutations().map(args => args[1])).toEqual(["daemon-reload", "enable"]);
    f.calls.length = 0; f.host.live = () => false; f.host.portFree = async () => true;
    expect(await f.run()).toBe(0); expect(f.mutations().map(args => args[1])).toEqual(["start"]);
  }
});

test("a launcher appearing while the port probe awaits prevents start", async () => {
  const f = fixture(); let live = false;
  f.host.live = () => live; f.host.portFree = async () => { live = true; return true; };
  expect(await f.run()).toBe(0); expect(f.mutations().map(args => args[1])).not.toContain("start");
});

test("a failed unit is reset and started on the next install", async () => {
  const f = fixture(); await f.run(); f.manager.active = "failed"; f.calls.length = 0;
  expect(await f.run()).toBe(0); expect(f.mutations().map(args => args[1])).toEqual(["reset-failed", "start"]);
});

test("macOS without a graphical manager refuses before writing or enabling", async () => {
  const f = fixture("darwin"); f.manager.graphical = false;
  expect(await f.run()).toBe(1); expect(existsSync(f.file)).toBe(false); expect(f.mutations()).toEqual([]);
  expect(f.output.join("\n")).toContain("service manager is unavailable");
});

test("macOS install starts a loaded agent again after a successful stop", async () => {
  const f = fixture("darwin"); await f.run(); f.manager.active = "inactive"; f.calls.length = 0;
  expect(await f.run()).toBe(0); expect(f.mutations()).toEqual([["kickstart", "gui/501/org.delegatus.server"]]);
});

for (const loaded of [false, true]) test(`macOS install restores persisted disabled state, loaded=${loaded}`, async () => {
  const f = fixture("darwin"); await f.run();
  const stamp = lstatSync(f.file);
  f.manager.disabled = true; f.manager.loaded = loaded; f.manager.active = loaded ? "active" : "inactive"; f.calls.length = 0;
  expect(await f.run()).toBe(0);
  expect(f.mutations()).toEqual(loaded ? [["enable", "gui/501/org.delegatus.server"]] : [["enable", "gui/501/org.delegatus.server"], ["bootstrap", "gui/501", f.file]]);
  expect(f.manager.disabled).toBe(false); expect(f.manager.active).toBe("active");
  expect(lstatSync(f.file).ino).toBe(stamp.ino); expect(lstatSync(f.file).mtimeMs).toBe(stamp.mtimeMs);
  f.calls.length = 0; expect(await f.run()).toBe(0); expect(f.mutations()).toEqual([]);
  expect(await f.run(["remove"])).toBe(0); expect(existsSync(f.file)).toBe(false);
  f.calls.length = 0; expect(await f.run(["remove"])).toBe(0); expect(f.mutations()).toEqual([]);
});

test("macOS enable failure keeps its plist and disabled state for a retry without starting", async () => {
  const f = fixture("darwin"); f.manager.disabled = true; f.manager.fail = "enable";
  expect(await f.run()).toBe(1); expect(existsSync(f.file)).toBe(true); expect(f.manager.disabled).toBe(true);
  expect(f.mutations()).toEqual([["enable", "gui/501/org.delegatus.server"]]);
  f.calls.length = 0; f.manager.fail = "";
  expect(await f.run()).toBe(0); expect(f.manager.disabled).toBe(false); expect(f.manager.active).toBe("active");
});

test("macOS unreadable disabled state refuses before writes or manager mutations", async () => {
  for (const code of [0, 1]) {
    const f = fixture("darwin"), run = f.host.run;
    f.host.run = async (...args) => args[1][0] === "print-disabled" ? { code, stdout: "changed output", stderr: "" } : run(...args);
    expect(await f.run()).toBe(1); expect(existsSync(f.file)).toBe(false); expect(f.mutations()).toEqual([]);
  }
});

test("macOS foreign plist cannot enable a disabled job", async () => {
  const f = fixture("darwin"); f.manager.disabled = true;
  mkdirSync(path.dirname(f.file), { recursive: true }); writeFileSync(f.file, "foreign plist");
  expect(await f.run()).toBe(1); expect(f.manager.disabled).toBe(true); expect(f.mutations()).toEqual([]);
});

test("macOS replacement during enable refuses bootstrap and preserves the replacement", async () => {
  const f = fixture("darwin"), run = f.host.run; f.manager.disabled = true;
  f.host.run = async (...args) => {
    const result = await run(...args);
    if (args[1][0] === "enable") writeFileSync(f.file, "foreign replacement");
    return result;
  };
  expect(await f.run()).toBe(1); expect(f.mutations()).toEqual([["enable", "gui/501/org.delegatus.server"]]);
  expect(readFileSync(f.file, "utf8")).toBe("foreign replacement");
});

test("macOS removes a disabled, unloaded agent twice without enabling it", async () => {
  const f = fixture("darwin"); await f.run(); f.manager.disabled = true; f.manager.loaded = false; f.manager.active = "inactive"; f.calls.length = 0;
  expect(await f.run(["remove"])).toBe(0); expect(existsSync(f.file)).toBe(false); expect(f.manager.disabled).toBe(true);
  expect(await f.run(["remove"])).toBe(0); expect(f.mutations()).toEqual([]);
});

test("macOS removal can delete an owned, unloaded plist without a graphical manager", async () => {
  const f = fixture("darwin"); await f.run(); f.manager.graphical = false; f.manager.loaded = false; f.calls.length = 0;
  expect(await f.run(["remove"])).toBe(0); expect(existsSync(f.file)).toBe(false); expect(f.mutations()).toEqual([]);
});

test("macOS disabled state survives command restarts through a disk-backed launchctl stub", () => {
  const f = fixture("darwin"), commands = path.join(f.base, "commands"); mkdirSync(commands);
  const state = path.join(f.base, "launchd.json"), calls = path.join(f.base, "launchd-calls.jsonl");
  writeFileSync(state, JSON.stringify({ disabled: true, loaded: false }));
  writeFileSync(path.join(commands, "launchctl"), `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2), file = ${JSON.stringify(state)};
const value = JSON.parse(fs.readFileSync(file, "utf8"));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
let code = 0;
if (args[0] === "print") code = args[1].includes("org.delegatus.server") ? Number(!value.loaded) : 0;
if (args[0] === "print-disabled") console.log('disabled services = {\\n "org.delegatus.server" => ' + value.disabled + '\\n}');
if (args[0] === "enable") value.disabled = false;
if (args[0] === "bootstrap") { if (value.disabled) code = 5; else value.loaded = true; }
if (args[0] === "bootout") value.loaded = false;
if (args[0] === "list") console.log('{ "PID" = 123; "LastExitStatus" = 0; }');
fs.writeFileSync(file, JSON.stringify(value)); process.exit(code);
`, { mode: 0o755 });
  const driver = path.join(f.base, "command.mjs");
  writeFileSync(driver, `
import { loginServiceHost, runServiceCommand } from ${JSON.stringify(path.resolve("bin/login-service.mjs"))};
import { inspectLoginService } from ${JSON.stringify(path.resolve("bin/login-service-status.mjs"))};
const host = { ...loginServiceHost(), platform: "darwin", uid: ${f.host.uid}, home: ${JSON.stringify(f.home)}, accountHome: ${JSON.stringify(f.home)}, container: false, temp: ${JSON.stringify(f.host.temp)}, live: () => false, portFree: async () => true };
if (process.argv[2] === "doctor") {
  host.inspect = async file => file === ${JSON.stringify(f.file)} && (await import("node:fs")).existsSync(file) ? "present" : "absent";
  console.log(JSON.stringify(await inspectLoginService(host, new AbortController().signal)));
} else process.exitCode = await runServiceCommand([process.argv[2]], { root: ${JSON.stringify(f.root)}, host });
`);
  const command = (action: string) => {
    const result = spawnSync(process.execPath, [driver, action], { env: { ...f.host.env, HOME: f.home, PATH: `${commands}:${path.dirname(process.execPath)}` }, encoding: "utf8", timeout: 10000 });
    expect(result.status, result.stderr + result.stdout).toBe(0); return result.stdout;
  };
  command("install");
  expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ disabled: false, loaded: true });
  writeFileSync(state, JSON.stringify({ disabled: true, loaded: false }));
  expect(JSON.parse(command("doctor"))).toEqual(["degraded", "SERVICE_DISABLED"]);
  command("install");
  expect(JSON.parse(command("doctor"))).toEqual(["available", "SERVICE_RUNNING"]);
  const first = readFileSync(calls, "utf8").trim().split("\n").length;
  command("install");
  expect(readFileSync(calls, "utf8").trim().split("\n").slice(first).map(line => JSON.parse(line)[0])).toEqual(["print", "print-disabled", "print", "list"]);
  command("remove"); expect(existsSync(f.file)).toBe(false); command("remove");
  expect(JSON.parse(command("doctor"))).toEqual(["degraded", "SERVICE_NOT_INSTALLED"]);
});

for (const reason of ["platform", "root", "container", "bun", "checkout", "temporary", "bunx", "package", "release", "reexec", "state", "value", "port"] as const) test(`refuses ${reason} without writes or manager mutations`, async () => {
  const f = fixture();
  if (reason === "platform") f.host.platform = "win32";
  if (reason === "root") f.host.uid = 0;
  if (reason === "container") f.host.container = true;
  if (reason === "bun") f.host.bun = "";
  if (reason === "checkout") writeFileSync(path.join(f.root, ".git"), "gitdir: fixture");
  if (reason === "temporary") f.host.temp = f.base;
  if (reason === "bunx") f.root = path.join(f.base, "bunx-501-test/package");
  if (reason === "package") rmSync(path.join(f.root, "dist/runtime-host.mjs"));
  if (reason === "release") f.root = path.join(f.base, "self-update/installation/releases/version");
  if (reason === "reexec") f.host.env.LLV_LAUNCHER_REEXEC = "1";
  if (reason === "state") f.host.env.LLV_STATE_DIR = "relative-state";
  if (reason === "value") f.host.env.LANG = "en\nInjected=1";
  const result = await runServiceCommand(reason === "port" ? ["install", "--port", "70000"] : ["install"], { root: f.root, host: f.host, log: () => {} });
  expect(result).toBe(1); expect(existsSync(f.file)).toBe(false); expect(f.calls).toEqual([]);
});

for (const kind of ["foreign", "symlink", "fragment"] as const) test(`preserves a ${kind} service during install and remove`, async () => {
  const f = fixture(); mkdirSync(path.dirname(f.file), { recursive: true });
  if (kind === "fragment") f.manager.fragment = "/etc/systemd/user/delegatus.service";
  else if (kind === "symlink") { const other = path.join(f.base, "other"); writeFileSync(other, "untouched"); symlinkSync(other, f.file); }
  else writeFileSync(f.file, "untouched");
  for (const action of ["install", "remove"]) {
    expect(await f.run([action])).toBe(1); expect(f.mutations()).toEqual([]);
    if (kind !== "fragment") expect(readFileSync(f.file, "utf8")).toBe("untouched");
  }
});

test("manager failure preserves the file for a recoverable retry", async () => {
  const f = fixture(); f.manager.fail = "enable";
  expect(await f.run()).toBe(1); expect(existsSync(f.file)).toBe(true);
  f.manager.fail = ""; expect(await f.run()).toBe(0); expect(f.manager.active).toBe("active");
  f.manager.fail = "disable"; expect(await f.run(["remove"])).toBe(1); expect(existsSync(f.file)).toBe(true);
});

test("removal ignores only its final reset-failed cleanup error", async () => {
  const f = fixture(); await f.run(); const run = f.host.run;
  f.host.run = async (...args) => {
    if (args[1].includes("reset-failed")) throw new Error("cleanup command unavailable");
    return run(...args);
  };
  expect(await f.run(["remove"])).toBe(0); expect(existsSync(f.file)).toBe(false);
});

test("replacement after a manager await refuses later effects", async () => {
  const f = fixture(); const run = f.host.run;
  f.host.run = async (...args) => {
    const result = await run(...args);
    if (args[1].includes("daemon-reload")) writeFileSync(f.file, "foreign replacement");
    return result;
  };
  expect(await f.run()).toBe(1); expect(f.mutations().map(args => args[1])).toEqual(["daemon-reload"]);
  expect(readFileSync(f.file, "utf8")).toBe("foreign replacement");
});

test("a real child with its recorded start identity prevents service start", async () => {
  const f = fixture();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: f.host.env, stdio: "ignore" });
  try {
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    const identity = readStartIdentity(child.pid!);
    expect(identity).toBeTruthy();
    const config = cliRuntimeHostConfig(f.root, { env: f.host.env, home: f.home });
    const record = path.join(config.stateDirectory, "self-update", `launcher-${config.installId}.json`);
    mkdirSync(path.dirname(record), { recursive: true });
    writeFileSync(record, JSON.stringify({ launcher: { pid: child.pid, startIdentity: identity } }));
    f.host.live = loginServiceHost().live;
    expect(await f.run()).toBe(0);
    expect(f.mutations().map(args => args[1])).toEqual(["daemon-reload", "enable"]);
    expect(readStartIdentity(child.pid!)).toBe(identity);
  } finally {
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    child.kill("SIGKILL"); await closed;
  }
});

test.skipIf(!Bun.which("systemd-analyze"))("the generated Linux unit passes the native parser in an isolated home", async () => {
  const f = fixture(); await f.run();
  const runtime = path.join(f.base, "runtime"); mkdirSync(runtime, { mode: 0o700 });
  const result = spawnSync("systemd-analyze", ["--user", "verify", f.file], {
    env: { ...process.env, HOME: f.home, XDG_CONFIG_HOME: path.dirname(path.dirname(path.dirname(f.file))), XDG_RUNTIME_DIR: runtime }, encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
});
