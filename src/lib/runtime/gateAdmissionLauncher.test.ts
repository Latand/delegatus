import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloudCheckInputs } from "../../../scripts/cloud-checks";
import { checkEnvironment, checkInputEnvironment, environmentFingerprint } from "../../../scripts/gate-cache";
import { createHookFixture } from "../../../scripts/local-gate.fixture";
import { fixture } from "../../../scripts/gate-slot.queue.fixture";
import { withoutInheritedGate } from "../testing/inheritedGateEnv";
import { realExec } from "../workflows/provision";
import { installedGateAdmissionEnv, resolveSignalTooling } from "./agentSignalSandbox";
import { gateAdmissionInterpreter, gateAdmissionLauncherParent } from "./gateAdmissionLauncher";
import { gateToolingFiles } from "./gateTooling";

// Bun reads the home directory once; the runner supplies a private HOME.
const repository = process.cwd();
const roots: string[] = [];
const restore: (() => void)[] = [];
afterEach(() => {
  for (const undo of restore.splice(0).reverse()) undo();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const temporary = (prefix: string) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); roots.push(dir); return dir; };
const setEnv = (name: string, value: string | undefined) => {
  const previous = process.env[name];
  restore.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
};
const chdir = (directory: string) => { const previous = process.cwd(); restore.push(() => process.chdir(previous)); process.chdir(directory); };

/** An installed release: the helper copies sit at a path of their own, as
 * each self-update release does. */
function installedRelease(layout: "scripts" | "dist/gate") {
  const dir = temporary("gate-admission-release-");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "delegatus-cli" }));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin/cli.mjs"), "");
  fs.writeFileSync(path.join(dir, "bin/agent-signal-sandbox.py"), "");
  fs.mkdirSync(path.join(dir, layout), { recursive: true });
  for (const name of gateToolingFiles) fs.copyFileSync(path.join(repository, "scripts", name), path.join(dir, layout, name));
  return dir;
}

test("a standalone install routes admission to the bundled gate with traced scripts present", () => {
  const root = installedRelease("scripts");
  fs.writeFileSync(path.join(root, "server.bun.js"), "");
  expect(() => resolveSignalTooling(root)).toThrow("Gate wrapper unavailable");
  fs.cpSync(path.join(root, "scripts"), path.join(root, "dist/gate"), { recursive: true });
  expect(resolveSignalTooling(root).gate).toBe(fs.realpathSync(path.join(root, "dist/gate/gate-slot.sh")));
});

function privateBun() {
  const bin = temporary("gate-admission-bin-");
  fs.copyFileSync(process.execPath, path.join(bin, "bun"), fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(path.join(bin, "bun"), 0o755);
  return path.join(bin, "bun");
}

function routedFrom(release: string, source: Partial<NodeJS.ProcessEnv>) {
  const previous = process.cwd();
  process.chdir(release);
  try { return installedGateAdmissionEnv(source); } finally { process.chdir(previous); }
}

function runLauncher(launcher: string, PATH: string, ...args: string[]) {
  const result = spawnSync(launcher, args, {
    env: { NODE_ENV: "test", PATH, HOME: os.homedir(), LLV_GATE_BUN: launcher },
    encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL",
  });
  expect(result.error).toBeUndefined();
  return result;
}

test.skipIf(process.platform !== "linux")("a bridged launcher pins the host Bun before PATH changes", () => {
  setEnv("LLV_DOCKER_NSENTER_SHIMS", "1");
  chdir(installedRelease("dist/gate"));
  const bun = privateBun();
  const image = temporary("gate-admission-image-");
  const shim = path.join(image, "bun");
  const packageBin = path.join(image, "package");
  fs.mkdirSync(packageBin);
  fs.writeFileSync(path.join(packageBin, "bun"), "#!/bin/bash\nexit 127\n", { mode: 0o755 });
  fs.symlinkSync(path.join(packageBin, "bun"), shim);
  fs.symlinkSync(process.execPath, path.join(image, "bun-container"));
  // Map only the Dockerfile's fixed shim location into the private image.
  const stat = fs.statSync;
  const mapping = spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) =>
    stat(file === "/usr/local/bin/bun" ? shim : file, options)) as typeof fs.statSync);
  restore.push(() => mapping.mockRestore());
  const imagePath = [image, packageBin].join(path.delimiter);
  const empty = temporary("gate-admission-empty-");
  expect(() => installedGateAdmissionEnv({ HOME: empty, PATH: imagePath })).toThrow(/executable Bun interpreter/);
  expect(fs.existsSync(gateAdmissionLauncherParent(empty))).toBe(false);
  const publication = installedGateAdmissionEnv({ PATH: imagePath }, "bun-container");
  const published = runLauncher(publication.LLV_GATE_BUN!, empty, "--version");
  expect(published.status, published.stderr).toBe(0);
  expect(published.stdout.trim()).toBe(Bun.version);
  const PATH = [imagePath, path.dirname(bun)].join(path.delimiter);
  const routed = installedGateAdmissionEnv({ PATH });
  const home = process.env.HOME || os.homedir();
  expect(routed.LLV_GATE_BUN?.startsWith(path.join(home, ".cache/delegatus/gate-admission") + path.sep)).toBe(true);
  // The image's Viewer runs under a container-only interpreter.
  expect(fs.readFileSync(routed.LLV_GATE_BUN!, "utf8")).not.toContain(process.execPath);
  expect(gateAdmissionInterpreter(routed.LLV_GATE_BUN)).toBeNull();
  const shadowed = [path.dirname(routed.LLV_GATE_BUN!), PATH].join(path.delimiter);
  expect(installedGateAdmissionEnv({ PATH: shadowed, ...routed })).toEqual(routed);
  const probe = 'const fs = require("node:fs"); console.log(JSON.stringify({ argv0: fs.readFileSync("/proc/self/cmdline", "utf8").split("\\0")[0], exe: fs.readlinkSync("/proc/self/exe") }))';
  for (const runtimePath of [shadowed, empty]) {
    const result = runLauncher(routed.LLV_GATE_BUN!, runtimePath, "-e", probe);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ argv0: bun, exe: fs.realpathSync(bun) });
  }
});

test.skipIf(process.platform !== "linux")("generation rejects a running Bun that lost execute permission", () => {
  const bun = privateBun(), home = temporary("gate-admission-home-");
  const release = installedRelease("scripts");
  const child = spawnSync(bun, ["-e", `
    import fs from "node:fs";
    import { installedGateAdmissionEnv } from "./src/lib/runtime/agentSignalSandbox";
    process.chdir(${JSON.stringify(release)});
    const copy = ${JSON.stringify(bun)};
    if (process.execPath !== fs.realpathSync(copy)) throw new Error("expected the private Bun copy");
    fs.chmodSync(copy, 0o600);
    for (const LLV_GATE_BUN of [undefined, process.execPath]) {
      try {
        installedGateAdmissionEnv({ HOME: process.env.HOME, PATH: process.env.HOME, LLV_GATE_BUN });
      } catch (error) {
        console.log(error.message);
      }
    }
  `], {
    cwd: repository, env: { ...process.env, HOME: home, PATH: home, LLV_DOCKER_NSENTER_SHIMS: "0" },
    encoding: "utf8", timeout: 3_000, killSignal: "SIGKILL",
  });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  const error = "Gate admission launcher cannot resolve an executable Bun interpreter";
  expect(child.stdout.trim().split("\n")).toEqual([error, error]);
  expect(fs.existsSync(gateAdmissionLauncherParent(home))).toBe(false);
});

test.skipIf(process.platform !== "linux").each(["launcher first", "launcher only", "no bun"])(
  "default admission runs the installation's Bun with %s on PATH", layout => {
    setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
    const home = temporary("gate-admission-home-");
    const launcher = routedFrom(installedRelease("scripts"), { HOME: home, PATH: home }).LLV_GATE_BUN!;
    const bin = path.dirname(launcher);
    const PATH = layout === "no bun" ? home : layout === "launcher only" ? bin : [bin, path.dirname(process.execPath)].join(path.delimiter);
    const result = runLauncher(launcher, PATH, "-e", 'console.log(require("node:fs").readlinkSync("/proc/self/exe"))');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(fs.realpathSync(process.execPath));
  });

test.skipIf(process.platform !== "linux")("only wait and claim switch helpers even when the launcher shadows Bun", () => {
  setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
  const release = installedRelease("scripts"), home = temporary("gate-admission-home-");
  const local = path.join(home, "cpu-admission.ts");
  for (const helper of [local, path.join(release, "scripts/cpu-admission.ts")]) {
    fs.writeFileSync(helper, 'console.log(JSON.stringify([import.meta.path, ...process.argv.slice(2)]));\n');
  }
  const launcher = routedFrom(release, { HOME: home }).LLV_GATE_BUN!;
  for (const mode of ["--reuse-slot", "--watch-wait", "--lock-fd", "--release-slot", "--wait", "--claim"]) {
    const result = runLauncher(launcher, path.dirname(launcher), local, mode, "two words", "");
    expect(result.status, result.stderr).toBe(0);
    const expected = ["--wait", "--claim"].includes(mode) ? path.join(release, "scripts/cpu-admission.ts") : local;
    expect(JSON.parse(result.stdout)).toEqual([fs.realpathSync(expected), mode, "two words", ""]);
  }
});

test.skipIf(process.platform !== "linux").each(["hard link", "symlink", "exec chain"])(
  "the launcher refuses a recursive %s within one process", kind => {
    setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
    const home = temporary("gate-admission-home-"), target = path.join(home, "caller's bun");
    fs.symlinkSync(process.execPath, target);
    const launcher = routedFrom(installedRelease("scripts"), { HOME: home, LLV_GATE_BUN: target }).LLV_GATE_BUN!;
    const first = runLauncher(launcher, home, "--version");
    expect(first.status, first.stderr).toBe(0);
    fs.unlinkSync(target);
    if (kind === "hard link") fs.linkSync(launcher, target);
    else if (kind === "symlink") fs.symlinkSync(launcher, target);
    else fs.writeFileSync(target, '#!/bin/bash\nexec "$LLV_GATE_BUN" "$@"\n', { mode: 0o700 });
    const refused = runLauncher(launcher, home, "--version");
    expect(refused.status).toBe(126);
    expect(refused.stderr).toMatch(kind === "exec chain" ? /^gate-admission: [^\n]*recursively\n$/ : /^gate-admission: [^\n]*itself\n$/);
  });

test.skipIf(process.platform !== "linux")("a named Bun skips an older launcher and stays pinned for nested processes", () => {
  setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
  const home = temporary("gate-admission-home-"), release = installedRelease("scripts");
  const older = routedFrom(release, { HOME: home }).LLV_GATE_BUN!;
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, "bun"));
  const PATH = [path.dirname(older), bin].join(path.delimiter);
  const launcher = routedFrom(release, { HOME: home, PATH, LLV_GATE_BUN: "bun" }).LLV_GATE_BUN!;
  expect(gateAdmissionInterpreter(launcher)).toBe("bun");
  const result = runLauncher(launcher, home, "-e", `
    const version = require("node:child_process").execFileSync(process.env.LLV_GATE_BUN, ["--version"],
      { encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL" });
    console.log(version.trim());
  `);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe(Bun.version);
});

test.skipIf(process.platform !== "linux")("generation rejects an unavailable interpreter before publishing a launcher", () => {
  setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
  const home = temporary("gate-admission-home-"), release = installedRelease("scripts");
  const file = path.join(home, "bun");
  fs.writeFileSync(file, "", { mode: 0o600 });
  for (const LLV_GATE_BUN of ["missing", file, home]) {
    expect(() => routedFrom(release, { HOME: home, PATH: home, LLV_GATE_BUN })).toThrow(/executable Bun interpreter/);
  }
  setEnv("LLV_DOCKER_NSENTER_SHIMS", "1");
  expect(() => routedFrom(installedRelease("dist/gate"), { HOME: home, PATH: home })).toThrow(/executable Bun interpreter/);
  expect(fs.existsSync(gateAdmissionLauncherParent(home))).toBe(false);
});

test.skipIf(process.platform !== "linux")("routing keys the recorded interpreter, so releases at different paths share one check key", () => {
  setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
  const first = installedRelease("scripts"), second = installedRelease("scripts");
  const base: Partial<NodeJS.ProcessEnv> = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
  for (const interpreter of [undefined, process.execPath]) {
    const source: Partial<NodeJS.ProcessEnv> = { ...base, ...(interpreter ? { LLV_GATE_BUN: interpreter } : {}) };
    const a = routedFrom(first, source), b = routedFrom(second, source);
    expect(a.LLV_GATE_BUN).toBeDefined();
    expect(b.LLV_GATE_BUN).toBeDefined();
    expect(a.LLV_GATE_BUN).not.toBe(b.LLV_GATE_BUN);
    // Rebinding a routed value keeps the original interpreter, or its absence.
    expect(gateAdmissionInterpreter(routedFrom(second, { ...source, ...a }).LLV_GATE_BUN)).toBe(interpreter ?? null);
    const unrouted = environmentFingerprint(checkEnvironment(source));
    expect(environmentFingerprint(checkEnvironment({ ...source, ...a }))).toBe(unrouted);
    expect(environmentFingerprint(checkEnvironment({ ...source, ...b }))).toBe(unrouted);
    expect(checkInputEnvironment(checkEnvironment({ ...source, ...a }))).toEqual(checkInputEnvironment(checkEnvironment(source)));
    // The running check still reaches the installed helper through the launcher.
    expect(checkEnvironment({ ...source, ...a }).LLV_GATE_BUN).toBe(a.LLV_GATE_BUN);
  }
  // A different interpreter is still a different check.
  const versioned = path.join(first, "bun-1.4.0");
  fs.symlinkSync(process.execPath, versioned);
  expect(environmentFingerprint(checkEnvironment(routedFrom(first, { ...base, LLV_GATE_BUN: versioned }))))
    .not.toBe(environmentFingerprint(checkEnvironment(routedFrom(first, { ...base, LLV_GATE_BUN: process.execPath }))));
});

test.skipIf(process.platform !== "linux")("Cloud publication inputs under routing equal the unrouted inputs", () => {
  setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
  const release = installedRelease("scripts");
  const publication = createHookFixture(repository, roots);
  const env: Partial<NodeJS.ProcessEnv> = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };
  const routed = { ...env, ...routedFrom(release, env) };
  expect(routed.LLV_GATE_BUN).toBeDefined();
  expect(cloudCheckInputs(publication.dir, routed)).toEqual(cloudCheckInputs(publication.dir, env));
  expect(cloudCheckInputs(publication.dir, routed)).not.toHaveProperty("LLV_GATE_BUN");
  // A tracked interpreter stays a tracked Cloud input; a host interpreter is
  // refused exactly as it is without routing.
  const tracked = { ...env, LLV_GATE_BUN: path.join(publication.dir, "scripts/gate-slot.sh") };
  expect(cloudCheckInputs(publication.dir, { ...tracked, ...routedFrom(release, tracked) })).toEqual(cloudCheckInputs(publication.dir, tracked));
  expect(cloudCheckInputs(publication.dir, tracked).LLV_GATE_BUN).toEqual({ file: "scripts/gate-slot.sh" });
  const host = { ...env, LLV_GATE_BUN: process.execPath };
  expect(() => cloudCheckInputs(publication.dir, host)).toThrow("outside tracked files");
  expect(() => cloudCheckInputs(publication.dir, { ...host, ...routedFrom(release, host) })).toThrow("outside tracked files");
});

test.skipIf(process.platform !== "linux")("a fixture gate started under a routed parent runs the checkout's own cpu-admission.ts", async () => {
  setEnv("LLV_DOCKER_NSENTER_SHIMS", undefined);
  // The installed release's helper answers every routed call with a refusal.
  const release = installedRelease("scripts");
  fs.writeFileSync(path.join(release, "scripts/cpu-admission.ts"), 'console.error("installed helper answered"); process.exit(2);\n');
  const routed = routedFrom(release, { LLV_GATE_BUN: process.execPath });
  const unrouted = routedFrom(release, {});
  expect(gateAdmissionInterpreter(routed.LLV_GATE_BUN)).toBe(process.execPath);
  expect(gateAdmissionInterpreter(unrouted.LLV_GATE_BUN)).toBeNull();
  const quiet = (env: NodeJS.ProcessEnv) => {
    fs.writeFileSync(env.LLV_GATE_PSI_FILE!, "some avg10=0.00 total=1\n");
    return { ...env, LLV_GATE_RUNNER: "off", LLV_GATE_SLOTS: "1" };
  };
  const control = fixture();
  try {
    // Control: the routed value itself reaches the installed helper.
    const reached = await realExec("bash", control.command("routed").slice(1), repository, { ...quiet(control.env), ...routed }, { signal: AbortSignal.timeout(20_000) });
    expect(reached.code, reached.stderr).toBe(2);
    expect(reached.stderr).toContain("installed helper answered");
  } finally { control.close(); }
  setEnv("LLV_GATE_BUN", routed.LLV_GATE_BUN);
  const f = fixture();
  try {
    expect((f.env as NodeJS.ProcessEnv).LLV_GATE_BUN).toBe(process.execPath);
    const result = await realExec("bash", f.command("own").slice(1), repository, quiet(f.env), { signal: AbortSignal.timeout(20_000) });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("installed helper answered");
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("own\n");
  } finally { f.close(); }
  // A launcher that recorded no interpreter leaves the fixture on PATH's Bun;
  // any other value is the caller's own choice and stays.
  expect(withoutInheritedGate({ ...process.env, LLV_GATE_BUN: unrouted.LLV_GATE_BUN }).LLV_GATE_BUN).toBeUndefined();
  expect(withoutInheritedGate({ ...process.env, LLV_GATE_BUN: "/opt/bun-1.4.0" }).LLV_GATE_BUN).toBe("/opt/bun-1.4.0");
}, 60_000);

test("only an admission launcher with its recorded interpreter is normalised", () => {
  const home = temporary("gate-admission-home-");
  const directory = path.join(home, ".cache/delegatus/gate-admission", "a".repeat(64));
  fs.mkdirSync(directory, { recursive: true });
  const launcher = path.join(directory, "bun");
  fs.writeFileSync(launcher, "#!/bin/bash\n");
  expect(gateAdmissionInterpreter(launcher)).toBeUndefined(); // no recorded interpreter
  fs.writeFileSync(path.join(directory, "interpreter"), "");
  expect(gateAdmissionInterpreter(launcher)).toBeNull();
  fs.writeFileSync(path.join(directory, "interpreter"), "/opt/bun-1.4.0");
  expect(gateAdmissionInterpreter(launcher)).toBe("/opt/bun-1.4.0");
  for (const other of [undefined, "", process.execPath, path.join(home, ".cache/delegatus/gate-admission/short/bun"),
    path.join(home, ".cache/delegatus/signal-tooling", "a".repeat(64), "bun")]) {
    expect(gateAdmissionInterpreter(other)).toBeUndefined();
  }
});
