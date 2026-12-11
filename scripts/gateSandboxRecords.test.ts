import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { hasActiveGateSandbox, recordGateSandbox, releaseGateSandbox, rollbackUnregisteredGateSandbox } from "./gateSandboxRecords";
import { removeTreeWithPermissionRepair } from "../src/lib/runtime/attemptTempRemoval";
import * as retentionInspection from "../src/lib/selfUpdate/retentionInspection";
import { createHookFixture } from "./local-gate.fixture";
import { createGateSandbox, isolatedEnvironment } from "./local-gate";

const root = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => {
  for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

test("gate sandbox inventory imports without resolving operator state", () => {
  const env = { ...process.env };
  delete env.LLV_STATE_DIR;
  delete env.LLV_STATE_OWNER;
  delete env.LLV_GATE_STATE_DIR;
  delete env.DELEGATUS_STATE_DIR;
  const result = spawnSync(process.execPath, ["-e", 'await import("./scripts/gateSandboxRecords.ts")'], {
    cwd: root, env, encoding: "utf8", timeout: 15_000,
  });
  expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
});

test("registration rollback keeps held allocations and never removes a replacement", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-registration-")); roots.push(parent);
  const recordDirectory = path.join(parent, "record-directory"); fs.mkdirSync(recordDirectory);
  const previous = process.env.LLV_GATE_SANDBOX_RECORD;
  process.env.LLV_GATE_SANDBOX_RECORD = recordDirectory;
  let workspace = "", identity: { directory: string; dev: number; ino: number; generation: string } | undefined, fd: number | undefined;
  try {
    expect(() => createGateSandbox("linux", () => {
      workspace = fs.mkdtempSync(path.join(parent, "delegatus-local-gate-"));
      const payload = path.join(workspace, "payload"); fs.writeFileSync(payload, "held");
      const stat = fs.lstatSync(workspace);
      identity = { directory: fs.realpathSync(workspace), dev: stat.dev, ino: stat.ino, generation: "fixed-generation" };
      fd = fs.openSync(payload, "r");
      return workspace;
    }, { NODE_ENV: "test", TMPDIR: parent })).toThrow();
    expect(fs.readFileSync(path.join(workspace, "payload"), "utf8")).toBe("held");
    fs.closeSync(fd!); fd = undefined;
    rollbackUnregisteredGateSandbox(workspace, identity);
    expect(fs.existsSync(workspace)).toBeFalse();

    let replacement = "", saved = "";
    const append = fs.appendFileSync.bind(fs);
    const patched = spyOn(fs, "appendFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, ...args: unknown[]) => {
      if (file === recordDirectory) {
        fs.renameSync(replacement, saved);
        fs.mkdirSync(replacement);
        fs.writeFileSync(path.join(replacement, "keep"), "replacement");
        throw Object.assign(new Error("registration refused"), { code: "EISDIR" });
      }
      return (append as (...values: unknown[]) => void)(file, data, ...args);
    }) as typeof fs.appendFileSync);
    try {
      expect(() => createGateSandbox("linux", () => {
        replacement = fs.mkdtempSync(path.join(parent, "delegatus-local-gate-"));
        saved = `${replacement}.saved`;
        fs.writeFileSync(path.join(replacement, "original"), "original");
        return replacement;
      }, { NODE_ENV: "test", TMPDIR: parent })).toThrow("registration refused");
      expect(fs.readFileSync(path.join(saved, "original"), "utf8")).toBe("original");
      expect(fs.readFileSync(path.join(replacement, "keep"), "utf8")).toBe("replacement");
    } finally { patched.mockRestore(); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (previous === undefined) delete process.env.LLV_GATE_SANDBOX_RECORD; else process.env.LLV_GATE_SANDBOX_RECORD = previous;
  }
});

test("release retains a workspace while another process holds its payload, then reclaims it", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-holder-")); roots.push(directory);
  const workspace = path.join(directory, "delegatus-local-gate-H1j2K3");
  fs.mkdirSync(workspace, { mode: 0o700 });
  const payload = path.join(workspace, "payload"); fs.writeFileSync(payload, "held");
  const journal = path.join(directory, "sandboxes.ndjson"); fs.writeFileSync(journal, "", { mode: 0o600 });
  const prior = process.env.LLV_GATE_SANDBOX_RECORD;
  process.env.LLV_GATE_SANDBOX_RECORD = journal;
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], "r");
    console.log("ready"); process.stdin.once("end", () => { fs.closeSync(fd); process.exit(0); }); setInterval(() => {}, 1000);
  `, payload], { cwd: workspace, stdio: ["pipe", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
    });
    expect(fs.readdirSync(`/proc/${child.pid}/fd`).map(fd => fs.readlinkSync(`/proc/${child.pid}/fd/${fd}`))).toContain(payload);
    recordGateSandbox(workspace);
    expect(() => releaseGateSandbox(workspace)).toThrow(/live process/);
    expect(fs.readFileSync(payload, "utf8")).toBe("held");
    const exited = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("exit", () => resolve()); });
    child.kill("SIGTERM"); await exited;
    releaseGateSandbox(workspace);
    expect(fs.existsSync(workspace)).toBeFalse();
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise<void>(resolve => child.once("exit", () => resolve())); }
    if (prior === undefined) delete process.env.LLV_GATE_SANDBOX_RECORD; else process.env.LLV_GATE_SANDBOX_RECORD = prior;
  }
});

test("release retains an allocation when process inventory is incomplete and retries after proof recovers", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-incomplete-inventory-")); roots.push(parent);
  const workspace = fs.mkdtempSync(path.join(parent, "delegatus-local-gate-"));
  fs.writeFileSync(path.join(workspace, "payload"), "retain");
  const journal = path.join(parent, "sandboxes.ndjson"); fs.writeFileSync(journal, "", { mode: 0o600 });
  const previous = process.env.LLV_GATE_SANDBOX_RECORD; process.env.LLV_GATE_SANDBOX_RECORD = journal;
  try {
    recordGateSandbox(workspace);
    const scan = spyOn(retentionInspection, "retentionProcessScan").mockReturnValue({ ownNamespace: "mnt:[fixture]", processes: [], complete: true,
      uncertain: [{ pid: 42, reason: "fixture:unavailable", roots: [workspace] }] });
    try {
      expect(() => releaseGateSandbox(workspace)).not.toThrow();
      expect(fs.readFileSync(path.join(workspace, "payload"), "utf8")).toBe("retain");
    } finally { scan.mockRestore(); }
    releaseGateSandbox(workspace);
    expect(fs.existsSync(workspace)).toBeFalse();
  } finally {
    if (previous === undefined) delete process.env.LLV_GATE_SANDBOX_RECORD; else process.env.LLV_GATE_SANDBOX_RECORD = previous;
  }
});

test.skipIf(process.platform !== "linux")("release preserves a live UNIX socket with no workspace file descriptor", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-socket-")); roots.push(parent);
  const workspace = path.join(parent, "delegatus-local-gate-S1t2U3"); fs.mkdirSync(workspace, { mode: 0o700 });
  const socket = path.join(workspace, "listener.sock"), journal = path.join(parent, "sandboxes.ndjson");
  fs.writeFileSync(journal, "", { mode: 0o600 });
  const previous = process.env.LLV_GATE_SANDBOX_RECORD;
  const server = createServer();
  try {
    await new Promise<void>(resolve => server.listen(socket, resolve));
    process.env.LLV_GATE_SANDBOX_RECORD = journal;
    recordGateSandbox(workspace);
    expect(() => releaseGateSandbox(workspace)).toThrow("UNIX socket remains");
    expect(fs.statSync(socket).isSocket()).toBeTrue();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    releaseGateSandbox(workspace);
    expect(fs.existsSync(workspace)).toBeFalse();
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    if (previous === undefined) delete process.env.LLV_GATE_SANDBOX_RECORD; else process.env.LLV_GATE_SANDBOX_RECORD = previous;
  }
});

test.skipIf(process.platform !== "linux")("release preserves a relative UNIX socket after its listener cwd moves", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-relative-socket-")); roots.push(parent);
  const workspace = path.join(parent, "delegatus-local-gate-R1s2T3"); fs.mkdirSync(workspace, { mode: 0o700 });
  const socket = path.join(workspace, "listener.sock"), journal = path.join(parent, "sandboxes.ndjson");
  fs.writeFileSync(journal, "", { mode: 0o600 });
  const previous = process.env.LLV_GATE_SANDBOX_RECORD;
  const child = spawn(process.execPath, ["-e", `
    const net = require("node:net"), server = net.createServer();
    server.listen("listener.sock", () => { process.chdir(process.argv[1]); console.log("ready");
      process.stdin.once("end", () => server.close(() => process.exit(0))); });
  `, parent], { cwd: workspace, stdio: ["pipe", "pipe", "inherit"] });
  try {
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.stdout.once("data", () => resolve()); });
    process.env.LLV_GATE_SANDBOX_RECORD = journal;
    recordGateSandbox(workspace);
    expect(() => releaseGateSandbox(workspace)).toThrow("UNIX socket remains");
    expect(fs.lstatSync(socket).isSocket()).toBeTrue();
    const exited = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("exit", () => resolve()); });
    child.kill("SIGTERM"); await exited;
    fs.unlinkSync(socket);
    releaseGateSandbox(workspace);
    expect(fs.existsSync(workspace)).toBeFalse();
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise<void>(resolve => child.once("exit", () => resolve())); }
    if (previous === undefined) delete process.env.LLV_GATE_SANDBOX_RECORD; else process.env.LLV_GATE_SANDBOX_RECORD = previous;
  }
});

test("permission repair refuses a mount boundary before deleting any payload", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-mount-fence-")); roots.push(root);
  const payload = path.join(root, "payload"); fs.writeFileSync(payload, "preserve");
  const read = fs.readFileSync.bind(fs);
  const mount = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === "/proc/self/mountinfo") return `1 0 0:1 / ${root}/nested rw - tmpfs tmpfs rw`;
    return (read as (...values: unknown[]) => Buffer | string)(file, ...args);
  }) as typeof fs.readFileSync);
  try {
    expect(() => removeTreeWithPermissionRepair(root, `${fs.statSync(root).dev}:${fs.statSync(root).ino}`)).toThrow("mount boundary");
    expect(fs.readFileSync(payload, "utf8")).toBe("preserve");
  } finally { mount.mockRestore(); }
});

for (const hook of ["pre-commit", "pre-push"]) test("a completed " + hook + " retires its allocation before a later path recreation", async () => {
  const fixture = createHookFixture(root, roots);
  fs.writeFileSync(path.join(fixture.dir, "example.ts"), "export const value = 2;\n");
  fixture.git("add", "example.ts");
  const env = isolatedEnvironment(path.join(fixture.dir, "isolated"), fixture.env);
  delete env.LLV_GATE_SANDBOX_RECORD;
  const allocation = path.join(fixture.dir, "allocation.json");
  const saved = path.join(fixture.dir, "retired");
  const preload = path.join(fixture.dir, "recreate.ts");
  fs.writeFileSync(preload, [
    'import fs from "node:fs"; import path from "node:path"; import { mock } from "bun:test";',
    "const allocate = fs.mkdtempSync, remove = fs.rmSync, rmdir = fs.rmdirSync; let directory;",
    "const patched = { ...fs, mkdtempSync: (prefix, options) => {",
    "  const result = allocate(prefix, options);",
    '  if (path.basename(String(prefix)) === "delegatus-local-gate-") {',
    "    directory = result; fs.writeFileSync(" + JSON.stringify(allocation) + ", JSON.stringify(result));",
    "  } return result;",
    "}, rmSync: (target, options) => {",
    "  if (directory && String(target) === directory) fs.renameSync(directory, " + JSON.stringify(saved) + ");",
    "  else remove(target, options);",
    "}, rmdirSync: (target, options) => {",
    "  if (directory && fs.realpathSync(target) === directory) fs.renameSync(target, " + JSON.stringify(saved) + ");",
    "  else rmdir(target, options);",
    "}};",
    'mock.module("node:fs", () => ({ ...patched, default: patched }));',
    'process.once("exit", () => {',
    "  if (!directory) return;",
    '  fs.mkdirSync(path.join(directory, "tmpdir"), { recursive: true });',
    '  fs.writeFileSync(path.join(directory, "keep"), "new allocation");',
    "});",
  ].join("\n"));
  const child = Bun.spawn([process.execPath, "--preload", preload, path.join(root, "scripts/local-gate.ts"), hook],
    { cwd: fixture.dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (!fs.existsSync(allocation)) throw new Error("hook did not allocate: " + JSON.stringify({ out, error, code }));
  const directory = JSON.parse(fs.readFileSync(allocation, "utf8"));
  roots.push(directory);
  expect({ out, error, code }).toMatchObject({ code: 0 });
  expect(fs.readFileSync(path.join(directory, "keep"), "utf8")).toBe("new allocation");
  expect(fs.statSync(saved).ino).not.toBe(fs.statSync(directory).ino);
}, 30_000);

for (const replacement of ["directory", "symlink", "reregistered"] as const) test("an unretired " + replacement + " swap still refuses cleanup and preserves both trees", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-swap-"));
  roots.push(directory);
  const env = isolatedEnvironment(directory, process.env);
  delete env.LLV_GATE_SANDBOX_RECORD;
  const allocation = path.join(directory, "allocation.json"), saved = path.join(directory, "saved");
  const script = path.join(directory, "swap.ts");
  fs.writeFileSync(script, [
    'import fs from "node:fs"; import path from "node:path";',
    "import { createGateSandbox } from " + JSON.stringify(path.join(root, "scripts/local-gate.ts")) + ";",
    "import { recordGateSandbox, releaseGateSandbox } from " + JSON.stringify(path.join(root, "scripts/gateSandboxRecords.ts")) + ";",
    "const directory = createGateSandbox();",
    replacement === "reregistered" ? "releaseGateSandbox(directory); fs.mkdirSync(directory); recordGateSandbox(directory);" : "",
    "fs.writeFileSync(" + JSON.stringify(allocation) + ", JSON.stringify(directory));",
    'fs.writeFileSync(path.join(directory, "original"), "original");',
    "fs.renameSync(directory, " + JSON.stringify(saved) + ");",
    replacement === "symlink"
      ? "fs.symlinkSync(" + JSON.stringify(saved) + ', directory, "dir");'
      : 'fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "keep"), "replacement");',
  ].join("\n"));
  const child = Bun.spawn([process.execPath, path.join(root, "scripts/owned-runner.ts"), ...(process.platform === "linux" ? [] : ["--portable"]), process.execPath, script],
    { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const created = JSON.parse(fs.readFileSync(allocation, "utf8"));
  roots.push(created);
  expect({ out, error, code }).toMatchObject({ code: 1 });
  expect(error).toContain("recorded gate sandbox changed identity");
  expect(fs.readFileSync(path.join(saved, "original"), "utf8")).toBe("original");
  if (replacement === "symlink") expect(fs.lstatSync(created).isSymbolicLink()).toBeTrue();
  else expect(fs.readFileSync(path.join(created, "keep"), "utf8")).toBe("replacement");
}, 30_000);

test("an explicitly retained sandbox survives outer owned-runner cleanup", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-retained-"));
  roots.push(directory);
  const env = isolatedEnvironment(directory, process.env);
  delete env.LLV_GATE_SANDBOX_RECORD;
  const allocation = path.join(directory, "allocation.json"), script = path.join(directory, "retain.ts");
  fs.writeFileSync(script, [
    'import fs from "node:fs";',
    "import { createGateSandbox } from " + JSON.stringify(path.join(root, "scripts/local-gate.ts")) + ";",
    "import { retainGateSandbox } from " + JSON.stringify(path.join(root, "scripts/gateSandboxRecords.ts")) + ";",
    "const sandbox = createGateSandbox(); fs.writeFileSync(" + JSON.stringify(allocation) + ", sandbox);",
    'fs.writeFileSync(sandbox + "/input.txt", "held for an unconfirmed consumer"); retainGateSandbox(sandbox);',
  ].join("\n"));
  const child = Bun.spawn([process.execPath, path.join(root, "scripts/owned-runner.ts"), ...(process.platform === "linux" ? [] : ["--portable"]), process.execPath, script],
    { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`retained sandbox child failed: ${out}\n${error}`);
  const sandbox = fs.readFileSync(allocation, "utf8");
  roots.push(sandbox);
  expect(fs.readFileSync(path.join(sandbox, "input.txt"), "utf8")).toBe("held for an unconfirmed consumer");
}, 30_000);

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "the owned runner removes an abandoned sealed cache without changing its linked targets", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sandbox-sealed-"));
    roots.push(directory);
    const env = isolatedEnvironment(directory, process.env);
    delete env.LLV_GATE_SANDBOX_RECORD;
    const outside = path.join(directory, "unowned");
    fs.mkdirSync(outside);
    const keeper = path.join(outside, "keep");
    fs.writeFileSync(keeper, "retain", { mode: 0o444 });
    fs.chmodSync(outside, 0o555);
    const allocation = path.join(directory, "allocation"), script = path.join(directory, "sealed.ts");
    fs.writeFileSync(script, [
      'import fs from "node:fs"; import path from "node:path";',
      "import { createGateSandbox } from " + JSON.stringify(path.join(root, "scripts/local-gate.ts")) + ";",
      "const sandbox = createGateSandbox();",
      "fs.writeFileSync(" + JSON.stringify(allocation) + ", sandbox);",
      'const modules = path.join(sandbox, "node_modules"), pkg = path.join(modules, "fixture");',
      "fs.mkdirSync(pkg, { recursive: true });",
      "fs.symlinkSync(" + JSON.stringify(outside) + ', path.join(pkg, "link"), "dir");',
      "fs.linkSync(" + JSON.stringify(keeper) + ', path.join(pkg, "file"));',
      "fs.chmodSync(pkg, 0o555); fs.chmodSync(modules, 0o555);",
    ].join("\n"));
    try {
      const child = Bun.spawn([process.execPath, path.join(root, "scripts/owned-runner.ts"), process.execPath, script],
        { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      const sandbox = fs.readFileSync(allocation, "utf8");
      try {
        expect({ out, error, code }).toMatchObject({ code: 0 });
        expect(fs.existsSync(sandbox)).toBeFalse();
        expect(fs.statSync(outside).mode & 0o777).toBe(0o555);
        expect(fs.statSync(keeper).mode & 0o777).toBe(0o444);
        expect(fs.readFileSync(keeper, "utf8")).toBe("retain");
      } finally {
        const modules = path.join(sandbox, "node_modules");
        for (const target of [modules, path.join(modules, "fixture")]) {
          if (fs.existsSync(target)) fs.chmodSync(target, 0o700);
        }
        fs.rmSync(sandbox, { recursive: true, force: true });
      }
    } finally { fs.chmodSync(outside, 0o700); }
  }, 30_000);

function activeJournalFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-journal-"));
  roots.push(root);
  const directory = path.join(root, "delegatus-local-gate-private");
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const journal = path.join(root, "sandboxes.ndjson");
  fs.writeFileSync(journal, "", { mode: 0o600 });
  const stat = fs.lstatSync(directory);
  const row = { directory: fs.realpathSync(directory), dev: stat.dev, ino: stat.ino, generation: "generation-a" };
  return { directory, journal, row };
}

test("an active journal entry recognizes its exact private directory allocation", () => {
  const fixture = activeJournalFixture();
  fs.writeFileSync(fixture.journal, JSON.stringify(fixture.row) + "\n");
  expect(hasActiveGateSandbox(fixture.directory, fixture.journal)).toBe(true);
});

test.each([
  ["missing journal", "missing"],
  ["journal without an allocation", "empty"],
  ["released allocation", "released"],
  ["retained allocation", "retained"],
] as const)("does not recognize a private gate-shaped directory with %s", (_name, state) => {
  const fixture = activeJournalFixture();
  if (state !== "missing" && state !== "empty") {
    fs.writeFileSync(fixture.journal, [
      JSON.stringify(fixture.row),
      JSON.stringify({ ...fixture.row, [state]: true }),
    ].join("\n") + "\n");
  }
  const journal = state === "missing" ? path.join(path.dirname(fixture.journal), "absent.ndjson") : fixture.journal;
  expect(hasActiveGateSandbox(fixture.directory, journal)).toBe(false);
});

test("does not recognize a journal entry for an earlier inode at the same path", () => {
  const fixture = activeJournalFixture();
  const old = fixture.directory + ".old";
  fs.renameSync(fixture.directory, old);
  fs.mkdirSync(fixture.directory, { mode: 0o700 });
  fs.chmodSync(fixture.directory, 0o700);
  const replacement = fs.lstatSync(fixture.directory);
  expect(replacement.ino).not.toBe(fixture.row.ino);
  fs.writeFileSync(fixture.journal, JSON.stringify(fixture.row) + "\n");
  expect(hasActiveGateSandbox(fixture.directory, fixture.journal)).toBe(false);
});
