import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { createPublicationFixtures } from "./publicationHook.fixture";
import { publicationHeadroom, publicationMemoryBytes, waitForPublicationMemory } from "./publication-memory";
import { publicationCheckBinding, readPublicationCheckReceipt } from "../src/lib/git/publicationCheckReceipt";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const roots: string[] = [];
const { fixture, nativeFixture, commitFixtureInputs } = createPublicationFixtures(path.resolve(import.meta.dir, ".."), roots);
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function memoryFixture(root: string) {
  const cgroup = path.join(root, "cgroup"), proc = path.join(root, "proc");
  const leaf = path.join(cgroup, "viewer", "worker");
  fs.mkdirSync(leaf, { recursive: true });
  fs.mkdirSync(path.join(proc, "self"), { recursive: true });
  fs.writeFileSync(path.join(proc, "self/cgroup"), "0::/viewer/worker\n");
  const meminfo = (available: number) => fs.writeFileSync(path.join(proc, "meminfo"),
    `MemTotal: ${32 * GiB / 1024} kB\nMemAvailable: ${available / 1024} kB\n`);
  const control = (group: string, max: number | "max", current: number) => {
    const dir = path.join(cgroup, group);
    fs.writeFileSync(path.join(dir, "memory.max"), String(max));
    fs.writeFileSync(path.join(dir, "memory.current"), String(current));
  };
  meminfo(24 * GiB);
  return { env: { LLV_GATE_PROC_ROOT: proc, LLV_GATE_CGROUP_ROOT: cgroup }, meminfo, control };
}

test("publication memory uses host headroom and every finite cgroup ancestor", () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "publication-memory-"));
  roots.push(root);
  const f = memoryFixture(root);
  f.control("", "max", 10 * GiB);
  f.control("viewer/worker", "max", 2 * GiB);
  expect(publicationHeadroom(f.env)).toEqual({ capacity: 32 * GiB, available: 24 * GiB });
  f.control("viewer", 16 * GiB, 6 * GiB);
  expect(publicationHeadroom(f.env)).toEqual({ capacity: 16 * GiB, available: 10 * GiB });
  f.meminfo(GiB);
  expect(publicationHeadroom(f.env)).toEqual({ capacity: 16 * GiB, available: GiB });
  f.control("viewer/worker", 14 * GiB, 16 * GiB);
  expect(publicationHeadroom(f.env)).toEqual({ capacity: 14 * GiB, available: 0 });
  fs.rmSync(path.join(f.env.LLV_GATE_CGROUP_ROOT, "viewer", "memory.current"));
  expect(publicationHeadroom(f.env)).toBeNull();
});

test.each(["0::/\n", ""])("a process at its cgroup namespace root reads the root limit and the walk ends (cgroup file %j)", cgroupFile => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "publication-memory-"));
  roots.push(root);
  const f = memoryFixture(root);
  fs.writeFileSync(path.join(f.env.LLV_GATE_PROC_ROOT, "self/cgroup"), cgroupFile);
  f.control("", 12 * GiB, 4 * GiB);
  // A walk that never stops must fail at this deadline instead of holding the file.
  const child = spawnSync(process.execPath, ["-e", `const { publicationHeadroom } = require(${JSON.stringify(path.join(import.meta.dir, "publication-memory.ts"))});
    process.stdout.write(JSON.stringify(publicationHeadroom(${JSON.stringify(f.env)})));`], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
  expect(child.signal, child.stderr).toBeNull();
  expect(JSON.parse(child.stdout)).toEqual({ capacity: 12 * GiB, available: 8 * GiB });
});

test("publication memory waits for heap plus 2 GiB and defers at 60 seconds", async () => {
  const required = publicationMemoryBytes("--max-old-space-size=11264");
  expect(required).toBe(13 * GiB);
  expect(publicationMemoryBytes("--max-old-space-size=1024")).toBe(required);
  expect(publicationMemoryBytes('--max_old_space_size "12288"')).toBe(14 * GiB);
  let clock = 0;
  const lines: string[] = [];
  const attempt = (available: () => number) => waitForPublicationMemory(required, line => lines.push(line),
    () => ({ capacity: 16 * GiB, available: available() }), () => clock, async ms => { clock += Number(ms); });
  expect(await attempt(() => clock < 2000 ? required - MiB : required)).toBeTrue();
  expect(clock).toBe(2_000);
  expect(lines).toEqual(["pre-push: waiting for publication memory (13312 MiB required)"]);
  clock = 0;
  expect(await attempt(() => required - MiB)).toBeFalse();
  expect(clock).toBe(60_000);
});

test.skipIf(process.platform !== "linux").each(["types", "Viewer build"] as const)("portable publication memory defers the %s plan, then records its RSS and passes", compiler => {
  const f = compiler === "Viewer build" ? nativeFixture() : fixture();
  const buildLog = f.writablePath(".git/viewer-build");
  const runtimeTests = ["scripts/runtime-smoke.test.ts", "src/lib/mcp/answerSizes.test.ts"];
  if (compiler === "Viewer build") {
    // Successful preparation keeps the admitted log private. Record the two
    // Bun test commands alongside the verifier stubs in the fixture's log.
    for (const file of runtimeTests) {
      fs.appendFileSync(f.writablePath(file), `
        import fs from "node:fs";
        import { fixtureWritePath } from ${JSON.stringify(f.writablePath("scripts/fixture-write-path.ts"))};
        test("record runtime check", () => {
          fs.appendFileSync(fixtureWritePath(${JSON.stringify(f.dir)}, process.env.HOOK_LOG),
            JSON.stringify({ args: [${JSON.stringify(file)}], names: [] }) + "\\n");
        });`);
    }
    fs.writeFileSync(f.writablePath("package.json"), JSON.stringify({ scripts: { build: '"$HOOK_BUN" scripts/build-fixture.ts' } }));
    fs.writeFileSync(f.writablePath("scripts/build-fixture.ts"), `
      import fs from "node:fs";
      import { fixtureWritePath } from "./fixture-write-path";
      if (process.env.LLV_GATE_FULL_TYPES !== fs.realpathSync(process.cwd())) throw new Error("missing full types binding");
      fs.appendFileSync(fixtureWritePath(${JSON.stringify(f.dir)}, ${JSON.stringify(buildLog)}), "build\\n");
    `);
    fs.mkdirSync(f.writablePath("src/runtime-host"), { recursive: true });
    fs.writeFileSync(f.writablePath("src/runtime-host/main.ts"), "// runtime change\n");
  }
  const fake = memoryFixture(f.writablePath(".git/memory"));
  fake.control("viewer", 12 * GiB, GiB);
  const systemctl = f.writablePath("shims/systemctl");
  fs.writeFileSync(systemctl, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  fs.mkdirSync(f.writablePath("scripts/gate-runner"));
  fs.writeFileSync(f.writablePath("scripts/gate-runner/.keep"), "");
  commitFixtureInputs(f);
  for (const key of ["LLV_GATE_SANDBOX_RECORD", "LLV_OWNED_RUN_COMPLETION_RECEIPT", "LLV_OWNED_RUN_COMPLETION_TOKEN"]) delete f.env[key];
  Object.assign(f.env, fake.env, { LLV_DOCKER_NSENTER_SHIMS: "1", NODE_OPTIONS: "--max-old-space-size=11264" });
  const refused = f.run(true);
  expect(refused.status, refused.stderr).toBe(75);
  expect(refused.stderr).toContain("using the documented portable cleanup fallback");
  expect(refused.stderr).toContain("publication memory admission deferred before checks started");
  expect(fs.existsSync(f.receipt)).toBeFalse();
  expect(fs.existsSync(buildLog)).toBeFalse();
  const calls = () => fs.existsSync(f.env.HOOK_LOG!) ? f.calls().map(call => call.args[0]).sort() : [];
  const checks = () => calls().filter(name => name !== "scripts/privacy-publication-gate.ts" && name !== "native-install");
  expect(checks()).toEqual([]);

  fake.control("viewer", 16 * GiB, GiB);
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  if (compiler === "Viewer build") {
    expect(fs.readFileSync(buildLog, "utf8")).toBe("build\n");
    const executed = checks().map(file => path.basename(file));
    for (const file of [...runtimeTests, "verify-viewer-runtime.ts", "verify-runtime-host.ts", "verify-bun-runtime-controls.ts"]) {
      expect(executed).toContain(path.basename(file));
    }
    expect(checks()).toContain("scripts/local-gate-tests.ts");
    expect(checks()).not.toContain("tsc");
  } else {
    expect(checks()).toEqual(["scripts/eslint-changes.ts", "scripts/local-gate-tests.ts", "tsc"]);
  }
  const receipt = readPublicationCheckReceipt(f.receipt, publicationCheckBinding(f.env));
  expect(receipt.peakRssBytes).toBeGreaterThan(0);
  expect(receipt.checksMs).toBeGreaterThan(0);
  const transported = f.run(false);
  expect(transported.status, transported.stderr).toBe(0);
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);
