import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { productionUpdatePorts, runUpdateCommand, UpdateCommandFailure } from "./production";
import { procBackend } from "@/lib/proc";
import { captureProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";
import { signalFixtureIdentity } from "@/lib/testing/fixtureProcess";
import { generateCodexSchemas } from "@/lib/accounts/codexPinnedProtocol";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function directory() { const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-prefix-")); roots.push(root); return root; }

/** Record the descendant a stub reports while it still runs. Cleanup signals
 * only that identity, never a pid read back after the process may be gone. */
function recordReportedDescendant(pidFile: string) {
  let identity: ProcessIdentity | null = null;
  const recording = setInterval(() => {
    if (identity === null && fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (pid > 0) identity = captureProcessIdentity(pid);
    }
  }, 5);
  return { stop: () => { clearInterval(recording); if (identity !== null) signalFixtureIdentity(identity, "SIGKILL"); } };
}

test("isolated install records exact ownership, suppresses scripts and passes no account environment", async () => {
  const root = directory(), stub = path.join(root, "bun"), versions = path.join(root, "versions");
  fs.writeFileSync(stub, `#!${process.execPath}
import fs from 'node:fs'; import path from 'node:path';
const prefix = process.argv[process.argv.indexOf('--cwd') + 1];
fs.writeFileSync(path.join(prefix, 'invocation.json'), JSON.stringify({args: process.argv.slice(2), env: Object.keys(process.env)}));
`, { mode: 0o700 });
  const ports = productionUpdatePorts({ bun: stub, probeFile: "unused", scratch: path.join(root, "scratch"), versionsDirectory: versions, current: () => true, report: async () => {} });
  const target = await ports.install("0.164.0", versions), prefix = path.resolve(target, "../../../../..");
  const invocation = JSON.parse(fs.readFileSync(path.join(prefix, "invocation.json"), "utf8"));
  expect(invocation.args).toContain("--ignore-scripts"); expect(invocation.args).toContain("--cwd");
  expect(invocation.env).not.toContain("OPENAI_API_KEY"); expect(invocation.env).not.toContain("GH_TOKEN");
  expect(JSON.parse(fs.readFileSync(path.join(prefix, "package.json"), "utf8")).dependencies).toEqual({ "@openai/codex": "0.164.0" });
  const unrelated = path.join(versions, "unrecorded"); fs.mkdirSync(unrelated);
  await ports.prune!([target]); expect(fs.existsSync(prefix)).toBeTrue();
  await ports.prune!([]); expect(fs.existsSync(prefix)).toBeFalse(); expect(fs.existsSync(unrelated)).toBeTrue();
});

test("failed install cleans only its recorded prefix and reports failure", async () => {
  const root = directory(), stub = path.join(root, "bun"), versions = path.join(root, "versions");
  fs.writeFileSync(stub, `#!${process.execPath}\nprocess.exit(23);\n`, { mode: 0o700 });
  const ports = productionUpdatePorts({ bun: stub, probeFile: "unused", scratch: path.join(root, "scratch"), versionsDirectory: versions, current: () => true, report: async () => {} });
  await expect(ports.install("0.164.0", versions)).rejects.toThrow("exit 23");
  const owned = JSON.parse(fs.readFileSync(path.join(versions, "owned.json"), "utf8"));
  expect(owned).toHaveLength(1); expect(fs.existsSync(owned[0])).toBeFalse();
  await ports.prune!([]); expect(JSON.parse(fs.readFileSync(path.join(versions, "owned.json"), "utf8"))).toEqual([]);
});

test("malformed prefix ownership cannot delete a neighbouring directory", async () => {
  const root = directory(), versions = path.join(root, "versions"), other = path.join(root, "other");
  fs.mkdirSync(versions); fs.mkdirSync(other); fs.writeFileSync(path.join(versions, "owned.json"), JSON.stringify([other]));
  const ports = productionUpdatePorts({ bun: process.execPath, probeFile: "unused", scratch: path.join(root, "scratch"), versionsDirectory: versions, current: () => true, report: async () => {} });
  await expect(ports.prune!([])).rejects.toThrow("invalid owned prefix manifest"); expect(fs.existsSync(other)).toBeTrue();
});

test("probe reports the exact failed boundary", async () => {
  const root = directory(), stub = path.join(root, "codex");
  fs.writeFileSync(stub, `#!${process.execPath}\nprocess.exit(23);\n`, { mode: 0o700 });
  const ports = productionUpdatePorts({ bun: process.execPath, probeFile: path.join(root, "missing-probe.test.ts"), scratch: path.join(root, "scratch"), current: () => true, report: async () => {} });
  await expect(ports.probe("0.167.0", stub)).rejects.toMatchObject({ check: "app-server schema" });
  await expect(ports.probe("0.163.0", stub)).rejects.toMatchObject({ check: "native queue fixture" });
  await expect(ports.probe("0.165.0", stub)).rejects.toMatchObject({ check: "native queue fixture" });
  await expect(ports.probe("0.166.0", stub)).rejects.toMatchObject({ check: "native queue fixture" });
});

test("schema generation waits for failed descendants to stop before rejecting", async () => {
  const root = directory(), pidFile = path.join(root, "schema-descendant.pid"), stub = path.join(root, "codex");
  fs.writeFileSync(stub, `#!${process.execPath}
const {spawn}=require('node:child_process'),fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));process.exit(23);
`, { mode: 0o700 });
  const descendant = recordReportedDescendant(pidFile);
  try {
    await expect(generateCodexSchemas(stub, { NODE_ENV: "test" }, { timeoutMs: 5_000 })).rejects.toThrow("failed (exit 23)");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(procBackend.pidAlive(pid) && !procBackend.processExited(pid)).toBeFalse();
  } finally {
    descendant.stop();
  }
});

test("schema generation deadline waits for descendant cleanup before rejecting", async () => {
  const root = directory(), pidFile = path.join(root, "schema-timeout-descendant.pid"), stub = path.join(root, "codex");
  fs.writeFileSync(stub, `#!${process.execPath}
const {spawn}=require('node:child_process'),fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000);
`, { mode: 0o700 });
  const descendant = recordReportedDescendant(pidFile);
  try {
    await expect(generateCodexSchemas(stub, { NODE_ENV: "test" }, { timeoutMs: 200 })).rejects.toThrow("failed (timed out)");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(procBackend.pidAlive(pid) && !procBackend.processExited(pid)).toBeFalse();
  } finally {
    descendant.stop();
  }
});

test("a failed command kills and verifies an unrefed descendant before rejecting", async () => {
  const root = directory(), pidFile = path.join(root, "descendant.pid");
  const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));process.exit(23);`;
  await expect(runUpdateCommand(process.execPath, ["-e", source], { NODE_ENV: "test" }, 5_000)).rejects.toThrow("command exit 23");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  expect(procBackend.pidAlive(pid) && !procBackend.processExited(pid)).toBeFalse();
});

test("a timed out command kills and verifies an unrefed descendant before rejecting", async () => {
  const root = directory(), pidFile = path.join(root, "timeout-descendant.pid");
  const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000);`;
  await expect(runUpdateCommand(process.execPath, ["-e", source], { NODE_ENV: "test" }, 200, undefined, async () => {
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    if (!fs.existsSync(pidFile)) throw new Error("timeout fixture did not become ready");
  })).rejects.toThrow("deadline or output bound");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  expect(procBackend.pidAlive(pid) && !procBackend.processExited(pid)).toBeFalse();
});

test("a canceled first install ends the running command with its group, and a cancel before the start runs nothing", async () => {
  const root = directory(), pidFile = path.join(root, "canceled-descendant.pid"), marker = path.join(root, "started");
  const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});child.unref();fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000);`;
  const cancel = new AbortController();
  const run = runUpdateCommand(process.execPath, ["-e", source], { NODE_ENV: "test" }, 30_000, undefined, undefined, cancel.signal);
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  cancel.abort();
  await expect(run).rejects.toThrow("command canceled");
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  expect(procBackend.pidAlive(pid) && !procBackend.processExited(pid)).toBeFalse();
  await expect(runUpdateCommand(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'')`], { NODE_ENV: "test" }, 5_000, undefined, undefined, cancel.signal)).rejects.toThrow("command canceled");
  expect(fs.existsSync(marker)).toBeFalse();
  /* The ports hand the same signal to the package install. */
  const stub = path.join(root, "bun");
  fs.writeFileSync(stub, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'')\n`, { mode: 0o700 });
  const ports = productionUpdatePorts({ bun: stub, probeFile: "unused", scratch: path.join(root, "scratch"), versionsDirectory: path.join(root, "versions"), current: () => true, report: async () => {}, signal: cancel.signal });
  await expect(ports.install("0.164.0", path.join(root, "versions"))).rejects.toThrow("command canceled");
  expect(fs.existsSync(marker)).toBeFalse();
});

test.skipIf(process.env.CODEX_UPDATE_NATIVE_SMOKE !== "1")("package artifacts install and probe a real CLI in a private prefix", async () => {
  const root = directory();
  const ports = productionUpdatePorts({ bun: process.execPath, probeFile: path.resolve("dist/gate/codex-probe.test.ts"), scratch: path.join(root, "scratch"), current: () => true, report: async () => {} });
  const target = await ports.install("0.164.0", path.join(root, "versions"));
  expect(await ports.version(target)).toBe("0.164.0");
  try { await ports.probe("0.164.0", target); }
  catch (error) {
    if (error instanceof Error && error.cause instanceof UpdateCommandFailure) console.error(error.cause.diagnostics);
    throw error;
  }
}, 240_000);
