import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyTestSupervisor } from "./isolated-environment";
import { gateToolFiles } from "./gate-cache";
import { buildManifest, physical, readEnvelope, terminalSchema, writeEnvelope } from "../src/lib/recordedChecks/wire";

const repo = path.resolve(import.meta.dir, "..");
const linux = test.skipIf(process.platform !== "linux");
type Fault = "runner guardian" | "fixture guardian" | "service" | "home" | "foreign" | "deadline";

test("service admission requires the native PID and exact cgroup with an unused portable field", () => {
  const service: NodeJS.ProcessEnv = {
    NODE_ENV: "test", HOME: "home", LLV_TEST_STARTUP_HOME: "home", LLV_CHECK_BROKER: "broker",
    LLV_CHECK_ENTRY_PID: "42", LLV_CHECK_ENTRY_SUPERVISOR: "41", LLV_OWNED_TEST_RUNNER_PID: "42",
    LLV_OWNED_TEST_RUN_CGROUP: "/group", INVOCATION_ID: "invocation", LLV_PORTABLE_TEST_RUNNER_PID: "0".repeat(20),
  };
  const verify = (changes: Partial<NodeJS.ProcessEnv>) => verifyTestSupervisor({ ...service, ...changes }, 42, 41, "0::/group");
  expect(() => verify({})).not.toThrow();
  for (const change of [{ LLV_OWNED_TEST_RUNNER_PID: "41" }, { LLV_PORTABLE_TEST_RUNNER_PID: "42" },
    { LLV_OWNED_TEST_RUN_CGROUP: "/other" }, { LLV_CHECK_ENTRY_SUPERVISOR: "40" }, { INVOCATION_ID: undefined },
    { LLV_TEST_STARTUP_HOME: "other" }, { LLV_CHECK_BROKER: undefined }]) expect(() => verify(change)).toThrow();
});

// A test process cannot mount an immutable filesystem. Supply just the mount
// observations and a private machine home in the fixture copy. The real gate,
// broker, Linux worker supervisor, Bun preloads and cleanup run as processes.
const observations = `
import os, pwd, types
from pathlib import Path
os.statvfs = lambda _: types.SimpleNamespace(f_flag=os.ST_RDONLY)
read_text = Path.read_text
Path.read_text = lambda self, *a, **kw: ("1 0 0:1 / " + str(Path.cwd()) + " ro - tmpfs tmpfs ro"
    if str(self) == "/proc/self/mountinfo" else read_text(self, *a, **kw))
pwd.getpwuid = lambda _: types.SimpleNamespace(pw_dir=str(Path.cwd().parent / "machine"))
`;

async function launch(custody: boolean, fault?: Fault) {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-gate-"));
  const source = path.join(box, "source"), tmp = path.join(box, "tmp");
  const script = (name: string) => path.join(source, "scripts", name);
  try {
    for (const name of ["home", "config", "cache", "data", "state", "tmp", "machine", "source/.gate/bin"]) {
      fs.mkdirSync(path.join(box, name), { recursive: true, mode: 0o700 });
    }
    for (const file of new Set([...gateToolFiles(repo), "scripts/isolated-entry.ts", "scripts/isolated-exec.py"])) {
      if (!fs.existsSync(path.join(repo, file))) continue;
      fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
      fs.copyFileSync(path.join(repo, file), path.join(source, file));
    }
    // Dependency caches can have sealed directories. Create our own parents
    // so the fixture can remove its copy without modifying cache permissions.
    const zod = path.join(repo, "node_modules/zod");
    for (const file of fs.readdirSync(zod, { recursive: true, encoding: "utf8" })) {
      const original = path.join(zod, file);
      if (!fs.statSync(original).isFile()) continue;
      const copy = path.join(source, "node_modules/zod", file);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(original, copy);
    }
    const bin = path.join(source, ".gate/bin");
    fs.copyFileSync(process.execPath, path.join(bin, "bun"));
    // The enclosing check owns the real queue. Never reach the host manager.
    fs.writeFileSync(script("cpu-admission.ts"), "process.exit(0)");
    for (const [name, body] of Object.entries({
      uname: "echo fixture", systemctl: fault === "service" ? "exit 0" : "exit 1",
      "systemd-run": 'echo "$PWD" >&2; for arg do case "$arg" in --unit=*) echo "$arg";; esac; done; exit 69',
    })) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
    const policy = script("isolated-exec.py");
    const inject = fault === "foreign" ? 'if sys.argv[1] == "test": child["UNEXPECTED"] = "fixture"'
      : fault === "home" ? 'if sys.argv[1] == "initial": child["LLV_TEST_STARTUP_HOME"] = str(box)'
      : fault === "runner guardian" || fault === "fixture guardian"
        ? `if phase == "guardian" and ledger.name == "${fault === "runner guardian" ? "children.jsonl" : "owned-test-children.jsonl"}": raise ValueError()`
        : fault === "deadline" ? 'if phase == "restart": __import__("time").sleep(10)' : "pass";
    const dispatch = fs.readFileSync(policy, "utf8").replace("    os.execve(bun,", `    ${inject}\n    os.execve(bun,`);
    fs.writeFileSync(policy, observations + dispatch);
    const file = "selected.test.ts";
    fs.writeFileSync(path.join(source, file), `
      import { test } from "bun:test";
      import fs from "node:fs";
      fs.appendFileSync("../imports", "imported\\n");
      test("selected", () => fs.appendFileSync("../imports", "ran\\n"));
    `);
    const log = path.join(tmp, "run.log"), manifest = path.join(box, "manifest.json");
    const args = ["--record-isolated", physical(source), log];
    if (custody) {
      writeEnvelope(manifest, await buildManifest({
        cwd: source, deadline: Date.now() + 30_000, executionMs: fault === "deadline" ? 3000 : 20_000,
        selection: [file], roots: [source, tmp].map(directory => ({ directory, purpose: "evidence" })),
        inputs: [{ root: source, file }], outputs: [{ root: tmp, file: "run.log" }],
        completion: { root: tmp, file: "complete.json" }, configurationDigest: "a".repeat(64), executionEnvironment: {},
      }));
      args.push("--manifest", manifest, "--");
    }
    const child = Bun.spawn(["/usr/bin/env", "-i", "/bin/bash", script("gate-slot.sh"), ...args,
      "bun", "test", "./" + file, "--timeout=5000"], { cwd: source, stderr: "pipe", stdout: "pipe", timeout: 35_000 });
    const [exit, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    const output = errors + (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "");
    const marker = path.join(box, "imports");
    const effect = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
    expect(fs.readdirSync(tmp).filter(name => /^(delegatus-|llv-test-run-)/.test(name)), output).toEqual([]);
    const cpu = path.join(box, "machine/.cache/delegatus-cpu");
    if (fs.existsSync(cpu)) expect(fs.readdirSync(cpu).filter(name => name.startsWith("budget-")), output).toEqual([]);
    expect(fs.existsSync(log + ".gate/exit"), output).toBe(true);
    expect(Number(fs.readFileSync(log + ".gate/exit", "utf8")), output).toBe(exit);
    const result = custody ? terminalSchema.parse(readEnvelope(log + ".gate/result.json")) : null;
    if (result) expect(result.wrapperExit).toBe(exit);
    return { exit, output, effect, result, box };
  } finally { fs.rmSync(box, { recursive: true, force: true }); }
}

for (const custody of [false, true]) linux(`one supervised restart imports the selected file once (manifest ${custody})`, async () => {
  const { exit, output, effect, result } = await launch(custody);
  expect(exit, output).toBe(0);
  expect(effect).toBe("imported\nran\n");
  expect(output.match(/isolated (initial|restart|test) Bun entry accepted/g)).toEqual([
    "isolated initial Bun entry accepted", "isolated restart Bun entry accepted", "isolated test Bun entry accepted",
  ]);
  if (result) expect(result.report).toMatchObject({ kind: "portable", phase: "close", cleanup: "confirmed", commandExit: 0 });
}, 45_000);

for (const [fault, receipt] of [
  ["runner guardian", "runner guardian refused"], ["fixture guardian", "fixture guardian refused"],
  ["service", "service startup refused"], ["home", "initial Bun entry refused"],
  ["foreign", "test Bun entry refused"], ["deadline", "restart dispatch accepted"],
] as const) linux(`refuse before selected import on ${fault}`, async () => {
  const { exit, output, effect, result, box } = await launch(true, fault);
  expect(exit, output).not.toBe(0);
  expect(output).toContain("isolated " + receipt);
  expect(effect).toBe("");
  expect(output).not.toContain(box);
  expect(output).not.toMatch(/delegatus-gate-.*\.service|ENOENT|Error:|UNEXPECTED/);
  if (fault === "service") expect(result?.report).toBeNull();
  if (fault === "runner guardian") {
    expect(result?.report).toMatchObject({ command: null, cleanup: "confirmed" });
    expect(output).not.toContain("initial dispatch");
  }
  if (fault === "deadline") expect(exit).toBe(124);
}, 45_000);
