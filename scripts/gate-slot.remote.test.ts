import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { publicationDeadlineKind, publicationFrozenInstallFailure } from "../src/lib/pipelines/publication";
import { createHookFixture } from "./local-gate.fixture";
import { fixture, until } from "./gate-slot.queue.fixture";

const gate = path.join(import.meta.dir, "gate-slot.sh");
function remoteFixture() {
  const f = fixture();
  const client = path.join(f.dir, "dg-run");
  fs.writeFileSync(client, `#!/bin/bash
src=$PWD
while (( $# )); do
  case "$1" in
    -C) src=$2; shift;;
    --list) exec git -C "$src" ls-files;;
    status) exit 0;;
    --) shift; break;;
  esac
  shift
done
exec 8>"$BARRIER.lock"
flock 8
echo ready > "$BARRIER.ready"
while [[ ! -e "$BARRIER.end" ]]; do sleep 0.05; done
if [[ $4 == dg-run-step ]]; then
  echo '{"id":"job","project":"p","tree":"t","message":"running on runner"}' >&2
  echo "$5 started"
  echo '{"id":"job","project":"p","tree":"t","message":"done","exit":0,"action":"run"}' >&2
  exit 0
fi
exit 23
`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...f.env, PATH: f.dir + path.delimiter + process.env.PATH, LLV_GATE_BUN: process.execPath,
    LLV_GATE_RUNNER: "off", LLV_GATE_SLOTS: "6", DELEGATUS_CPU_PRESSURE: "off",
    LLV_GATE_SANDBOX_RECORD: undefined, LLV_GATE_PLAN_HANDOFF: undefined, LLV_GATE_PUSH_DEADLINE: undefined,
    LLV_GATE_CHECK_ROOT: undefined, LLV_GATE_CHECK_ROOT_DIRECTORY_IDENTITY: undefined, LLV_GATE_CHECK_LAUNCH_ROOT: undefined,
    LLV_GATE_RUNNER_CACHE: path.join(f.dir, "cache"), LLV_OWNED_RUN_TIMEOUT_MS: "30000",
    LLV_STATE_DIR: path.join(f.dir, "state"), TMPDIR: f.dir,
  };
  env.LLV_CHECK_ADMISSION_FILE = env.LLV_GATE_CHECK_ADMISSION_FILE = path.join(f.dir, "checks.sqlite");
  const roots: string[] = [];
  const jobs: ReturnType<typeof launch>[] = [];
  function launch(name: string, command: string[], cwd = process.cwd(), extra: Partial<NodeJS.ProcessEnv> = {}) {
    const barrier = path.join(f.dir, name);
    const child = Bun.spawn(command, { cwd, env: { ...env, ...extra, BARRIER: barrier }, stdout: "pipe", stderr: "pipe" });
    const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then(parts => parts.join(""));
    const ready = () => fs.existsSync(barrier + ".ready");
    const release = () => fs.writeFileSync(barrier + ".end", "");
    const started = async () => {
      await until(() => ready() || child.exitCode !== null, 15_000);
      if (!ready()) {
        const log = command[2] === "--record" ? command[3] : undefined;
        throw new Error(await output + (log && fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""));
      }
    };
    return { child, output, ready, release, started };
  }
  const start = (...args: Parameters<typeof launch>) => {
    const job = launch(...args);
    jobs.push(job);
    return job;
  };
  const active = () => f.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tickets WHERE key GLOB 'command:gate-active:*'").get()!.n;
  const close = async () => {
    for (const job of jobs) job.release();
    await Promise.all(jobs.map(job => job.child.exited));
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    f.close();
  };
  function checkout(file = "example.ts") {
    const hook: ReturnType<typeof createHookFixture> & { env: NodeJS.ProcessEnv } = createHookFixture(process.cwd(), roots);
    fs.mkdirSync(hook.writablePath("scripts/gate-runner"));
    fs.writeFileSync(hook.writablePath("scripts/gate-runner/README"), "fixture");
    fs.writeFileSync(hook.writablePath("scripts/privacy-publication-gate.ts"), "process.exit(0)");
    if (file === "package.json") {
      for (const test of ["audit-with-retry", "supply-chain-check"]) {
        fs.writeFileSync(hook.writablePath(`scripts/${test}.test.ts`), "// remote payload");
      }
    }
    fs.appendFileSync(hook.writablePath(file), "\n");
    hook.git("config", "core.hooksPath", "/dev/null");
    hook.git("add", ".");
    hook.git("commit", "-qm", "change");
    const config = path.join(f.dir, "runner.json");
    fs.writeFileSync(config, JSON.stringify({ dgRun: true }));
    const settings: NodeJS.ProcessEnv = { ...hook.env, ...env, NODE_ENV: "production" as const, LLV_GATE_RUNNER: undefined,
      LLV_GATE_RUNNER_CONFIG: config, PATH: f.dir + path.delimiter + hook.env.PATH };
    return { hook, settings };
  }
  return { ...f, env, start, active, client, close, checkout };
}

test.skipIf(process.platform !== "linux")("six waiting dg-run clients leave six slots free and a local check can start", async () => {
  const f = remoteFixture();
  try {
    // Exercise the legacy drain check too. An empty, never-used pool skips it.
    f.db.exec(`UPDATE admission SET last = 1;
      CREATE TABLE seen (key TEXT);
      CREATE TRIGGER capture AFTER INSERT ON tickets BEGIN INSERT INTO seen VALUES (NEW.key); END`);
    const jobs = Array.from({ length: 6 }, (_, index) =>
      f.start(String(index), ["bash", gate, index % 2 ? f.client : "dg-run", "--", "true"]));
    await until(() => jobs.every(job => job.ready() || job.child.exitCode !== null), 30_000);
    for (const job of jobs) if (!job.ready()) throw new Error(await job.output);
    const free = Array.from({ length: 6 }, (_, index) =>
      spawnSync("flock", ["-n", path.join(f.dir, `llv-heavy-gate.slot${index + 1}.lock`), "true"]).status === 0).filter(Boolean).length;
    console.log("six waiting clients", { active: f.active(), waiting: f.count(), free });
    expect(free).toBe(6);
    expect(f.active()).toBe(0);
    expect(f.count()).toBe(0);
    expect(f.db.query("SELECT last FROM admission").get()).toEqual({ last: 1 });
    expect(f.db.query("SELECT key FROM seen").all()).toEqual([]);
    const local = f.start("local", f.command("started"));
    await until(() => local.child.exitCode !== null, 10_000);
    expect(await local.child.exited, await local.output).toBe(0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT!, "utf8")).toBe("started\n");
    for (const job of jobs) job.release();
    for (const job of jobs) expect(await job.child.exited, await job.output).toBe(23);
  } finally { await f.close(); }
}, 60_000);

test.skipIf(process.platform !== "linux")("namespace drain follows only the guardian of a live exempt runner", async () => {
  const f = remoteFixture();
  try {
    f.db.exec("UPDATE admission SET last = 1");
    // Exercise the wrapper's no-manager dispatch and real procfs ancestry.
    // Stand in for the delegated cgroup on runners without a writable one.
    const wrapper = path.join(f.dir, "gate-slot.sh"), runner = path.join(f.dir, "owned-runner.ts");
    fs.copyFileSync(gate, wrapper);
    fs.symlinkSync(path.join(import.meta.dir, "cpu-admission.ts"), path.join(f.dir, "cpu-admission.ts"));
    fs.writeFileSync(path.join(f.dir, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(runner, `
      import fs from "node:fs";
      const file = process.env.BARRIER;
      if (process.argv[2] === "--namespace-guardian") {
        fs.writeFileSync(file + ".ready", "");
        while (!fs.existsSync(file + ".end")) await Bun.sleep(10);
        process.exit(0);
      }
      if (process.argv[2] !== "--namespace") process.exit(2);
      const guardian = Bun.spawn([process.execPath, import.meta.path, "--namespace-guardian", file + ".json"],
        { env: { ...process.env, BARRIER: file + ".guardian" } });
      while (!fs.existsSync(file + ".guardian.ready")) {
        if (guardian.exitCode !== null) process.exit(3);
        await Bun.sleep(10);
      }
      const code = await Bun.spawn(process.argv.slice(3)).exited;
      fs.writeFileSync(file + ".guardian.end", "");
      await guardian.exited;
      process.exit(code);
    `);
    const remote = f.start("remote", ["bash", wrapper, "dg-run", "--", "true"], f.dir, { LLV_SIGNAL_SANDBOX: "{}" });
    await remote.started();
    expect(f.active()).toBe(0);
    expect(f.count()).toBe(0);
    const unrelated = f.start("other", [process.execPath, runner, "--namespace-guardian", path.join(f.dir, "remote.json")]);
    await unrelated.started();
    const log = path.join(f.dir, "local.log");
    const local = f.start("local", ["bash", "-c", 'exec "$@" 2>"$BARRIER.log"', "local", ...f.command("started")],
      undefined, { LLV_GATE_PUBLICATION_ADMIT_BY: String(Date.now() + 20_000) });
    await until(() => fs.existsSync(log) && fs.readFileSync(log, "utf8").includes("Waiting for legacy heavy commands to drain"));
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT!)).toBe(false);
    unrelated.release();
    expect(await unrelated.child.exited).toBe(0);
    await until(() => local.child.exitCode !== null, 10_000);
    expect(await local.child.exited, fs.readFileSync(log, "utf8")).toBe(0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT!, "utf8")).toBe("started\n");
    expect(remote.child.exitCode).toBeNull();
    remote.release();
    expect(await remote.child.exited, await remote.output).toBe(23);
  } finally { await f.close(); }
}, 60_000);

test.skipIf(process.platform !== "linux").each(["stage", "commit", "step", "types", "push", "recorded", "mixed"])(
  "%s keeps local admission limited to steps that run here", async kind => {
    const f = remoteFixture();
    try {
      const { hook, settings } = f.checkout(kind === "mixed" ? "package.json" : "example.ts");
      const stage = path.join(import.meta.dir, "stage-checkout.ts");
      const step = path.join(import.meta.dir, "dg-run-step.ts");
      const command = kind === "step" ? ["bash", gate, process.execPath, step, "--dg-run", f.client, "--project", "p",
        "--report", path.join(f.dir, "report"), "--", "true"]
        : kind === "stage" || kind === "commit" ? ["bash", gate, process.execPath, stage, "--job", ...(kind === "commit" ? ["HEAD"] : []), "--", "dg-run", "--", "true"]
        : kind === "types" ? [process.execPath, "scripts/local-gate.ts", "check-step", "types"]
        : kind === "recorded" ? ["bash", gate, "--record", path.join(f.dir, "hook.log"), ".githooks/pre-push"]
        : ["bash", ".githooks/pre-push"];
      // Override the test process default in launch() too. The recorder
      // pins test fixtures to this host when the startup home is present.
      if (kind === "recorded") settings.LLV_TEST_STARTUP_HOME = undefined;
      f.db.exec("UPDATE admission SET last = 1; CREATE TABLE grants (at INTEGER); CREATE TRIGGER capture AFTER UPDATE OF last ON admission BEGIN INSERT INTO grants VALUES (NEW.last); END");
      const job = f.start("remote", command, hook.dir, settings);
      await job.started();
      expect(f.active()).toBe(0);
      expect(f.count()).toBe(0);
      const grants = () => f.db.query("SELECT * FROM grants").all().length;
      expect(grants()).toBe(kind === "mixed" ? 1 : 0);
      const local = f.start("local", f.command("started"));
      await until(() => local.child.exitCode !== null, 10_000);
      expect(await local.child.exited, await local.output).toBe(0);
      job.release();
      expect(await job.child.exited, await job.output).toBe(kind === "stage" || kind === "commit" ? 23 : 0);
      expect(grants()).toBe(kind === "mixed" ? 3 : 1);
      expect(f.active()).toBe(0);
      if (kind === "types" || kind === "push" || kind === "mixed") expect(await job.output).toContain("test machine receipt");
    } finally { await f.close(); }
  }, 60_000);

test.skipIf(process.platform !== "linux").each(["frozen install", "supply chain", "admitted failure"])(
  "routed publication distinguishes CPU expiry from a check refusal (%s)", async kind => {
    const f = remoteFixture();
    try {
      const { hook, settings } = f.checkout("package.json");
      const failed = kind === "admitted failure";
      if (failed) {
        // Even the helper's exact diagnostic and exit code can come from
        // an admitted command. Its failure must still stop publication.
        const shim = hook.writablePath("shims/bun");
        fs.writeFileSync(shim, fs.readFileSync(shim, "utf8").replace("#!/bin/bash", `#!/bin/bash
if [[ $1 == install ]]; then
  echo "gate-slot: publication CPU admission expired before checks started" >&2
  exit 76
fi`));
        hook.git("commit", "-qam", "exercise install failure");
      }
      const clock = path.join(f.dir, "clock.ts"), bun = path.join(f.dir, "gate-bun");
      const expire = path.join(f.dir, "expire");
      fs.writeFileSync(clock, `import fs from "node:fs";
        const now = Date.now;
        Date.now = () => fs.existsSync(${JSON.stringify(expire)}) ? Number(process.env.LLV_GATE_PUBLICATION_ADMIT_BY) : now();`);
      fs.writeFileSync(bun, `#!/bin/bash
if [[ $2 == --wait ]]; then exec "$HOOK_BUN" --preload "${clock}" "$@"; fi
exec "$HOOK_BUN" "$@"
`, { mode: 0o755 });
      const hold = async () => {
        const busy = f.start("busy", ["flock", path.join(f.dir, "llv-heavy-gate.slot1.lock"), f.client, "--", "true"]);
        await busy.started();
      };
      if (kind === "frozen install") await hold();
      const job = f.start("plan", [process.execPath, "scripts/local-gate.ts", "pre-push", "--publication-prepare"], hook.dir, {
        ...settings, LLV_GATE_SLOTS: "1", LLV_GATE_BUN: bun,
        LLV_GATE_PUBLICATION_RECEIPT: hook.writablePath(".git/receipt"), LLV_GATE_PUBLICATION_ID: "operation",
        LLV_GATE_PUBLICATION_EPOCH: "1", LLV_GATE_PUBLICATION_FENCE: "fixture", LLV_GATE_PUBLICATION_REF: "refs/heads/main",
        LLV_GATE_PUBLICATION_REMOTE_HEAD: "0".repeat(40), LLV_GATE_PUSH_HEAD: hook.git("rev-parse", "HEAD").toString().trim(),
      });
      if (kind === "supply chain") {
        await job.started();
        await hold();
        job.release();
      }
      if (!failed) {
        await until(() => f.count() > 0 || job.child.exitCode !== null, 15_000);
        if (!f.count()) throw new Error(await job.output);
        fs.writeFileSync(expire, "");
      }
      const code = await job.child.exited, output = await job.output;
      expect(code, output).toBe(failed ? 1 : 76);
      expect(output).toContain("publication CPU admission expired before checks started");
      expect(publicationDeadlineKind(output)).toBe(failed ? null : "admission");
      expect(publicationFrozenInstallFailure(output)).toBe(failed);
      expect(publicationDeadlineKind(output + "\npre-push: types: failed (1)")).toBeNull();
      expect(publicationDeadlineKind(output + "\nowned runner: portable cleanup failed: fixture")).toBeNull();
      expect(publicationDeadlineKind(output + "\npre-push: bash failed (76); gate failed")).toBeNull();
      expect(f.count()).toBe(0);
      expect(f.active()).toBe(0);
    } finally { await f.close(); }
  }, 60_000);

test.skipIf(process.platform !== "linux")("check-step refuses a route change across cleanup bootstrap before any local ticket", async () => {
  const f = remoteFixture();
  try {
    const { hook, settings } = f.checkout();
    const preload = path.join(f.dir, "route.ts");
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      if (process.env.LLV_GATE_SANDBOX_RECORD && process.argv[2] === "check-step") {
        fs.unlinkSync(process.env.LLV_GATE_RUNNER_CONFIG);
      }
    `);
    f.db.exec("CREATE TABLE seen (key TEXT); CREATE TRIGGER capture AFTER INSERT ON tickets BEGIN INSERT INTO seen VALUES (NEW.key); END");
    const job = f.start("types", [process.execPath, "--preload", preload, "scripts/local-gate.ts", "check-step", "types"],
      hook.dir, settings);
    job.release();
    expect(await job.child.exited, await job.output).toBe(75);
    expect(await job.output).toContain("routing changed before the plan started");
    expect(fs.existsSync(settings.LLV_GATE_RUNNER_CONFIG!)).toBe(false);
    expect(f.db.query("SELECT key FROM seen").all()).toEqual([]);
    expect(fs.existsSync(hook.env.HOOK_LOG!)).toBe(false);
    expect(job.ready()).toBe(false);
  } finally { await f.close(); }
}, 60_000);

test.skipIf(process.platform !== "linux")("a mixed shell holds a place and lookalikes must pass local admission", async () => {
  const f = remoteFixture();
  try {
    const job = f.start("mixed", ["bash", gate, "bash", "-c", "true && dg-run -- true"]);
    await job.started();
    expect(f.active()).toBe(1);
    job.release();
    expect(await job.child.exited, await job.output).toBe(23);
    const step = path.join(import.meta.dir, "dg-run-step.ts");
    const stage = path.join(import.meta.dir, "stage-checkout.ts");
    const fake = path.join(f.dir, "lookalike");
    fs.mkdirSync(fake);
    for (const name of ["bun", "dg-run", "dg-run-step.ts", "stage-checkout.ts"]) fs.writeFileSync(path.join(fake, name), "exit 1", { mode: 0o755 });
    for (const argv of [
      ["echo", "dg-run"], [path.join(fake, "dg-run")], ["env", "dg-run", "--", "true"],
      [process.execPath, stage, "--job", "--", "bash", "dg-run"],
      [process.execPath, path.join(fake, "stage-checkout.ts"), "--job", "--", "dg-run"],
      [process.execPath, path.join(fake, "dg-run-step.ts"), "--dg-run", f.client, "--", "true"],
      [path.join(fake, "bun"), step, "--dg-run", f.client, "--", "true"],
      [process.execPath, step, "--dg-run", "bash", "--dg-run", f.client, "--", "true"],
      [process.execPath, step, "--", "--dg-run", f.client],
    ]) {
      const refused = f.start("refused", ["bash", gate, ...argv], undefined, { LLV_GATE_PUBLICATION_ADMIT_BY: "1" });
      refused.release();
      expect(await refused.child.exited, argv.join(" ") + await refused.output).toBe(76);
    }
    expect(f.count()).toBe(0);
  } finally { await f.close(); }
}, 60_000);

test.skipIf(process.platform !== "linux").each([false, true])("recorded dg-run keeps wait and cleanup (cancel=%s)", async cancel => {
  const f = remoteFixture();
  try {
    const log = path.join(f.dir, "client.log");
    const job = f.start("client", ["bash", gate, "--record", log, "dg-run", "--", "true"]);
    await job.started();
    expect(f.active()).toBe(0);
    expect(f.count()).toBe(0);
    const wait = () => spawnSync("bash", [gate, "--wait", log, "0.01"], { env: f.env, encoding: "utf8" });
    expect(wait().stdout).toContain("running");
    if (cancel) job.child.kill("SIGTERM");
    else job.release();
    const code = await job.child.exited;
    if (cancel) expect(code).not.toBe(0);
    else expect(code, await job.output).toBe(23);
    expect(wait().status).toBe(code);
    expect(spawnSync("flock", ["-n", path.join(f.dir, "client.lock"), "true"]).status).toBe(0);
    expect(fs.existsSync(log + ".gate/wait-only.json")).toBe(false);
  } finally { await f.close(); }
}, 60_000);

test.skipIf(process.platform !== "linux").each(["declined SSH", "disabled runner"])(
  "%s reaches local admission before the check can run", async kind => {
    const f = remoteFixture();
    try {
      const { hook, settings } = f.checkout();
      const ssh = kind === "declined SSH";
      const command = ssh ? ["bash", gate, "bun", "scripts/eslint-changes.ts"]
        : [process.execPath, "scripts/local-gate.ts", "check-step", "types"];
      const job = f.start("fallback", command, hook.dir, {
        ...settings, LLV_GATE_RUNNER: ssh ? "fixture" : "off", LLV_GATE_RUNNER_SSH: "/bin/false", LLV_GATE_PUBLICATION_ADMIT_BY: "1",
      });
      expect(await job.child.exited, await job.output).toBe(76);
      if (ssh) expect(await job.output).toContain("gate-runner: running here:");
      expect(await job.output).toContain("publication CPU admission expired");
      expect(f.count()).toBe(0);
    } finally { await f.close(); }
  }, 30_000);
