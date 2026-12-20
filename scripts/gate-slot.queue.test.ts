import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { installedGateAdmissionEnv } from "../src/lib/runtime/agentSignalSandbox";
import { CPU_QUEUE_MAX_WAIT_MS, CPU_QUEUE_SPACING_MS, CpuAdmissionQueue, inheritedCpuSlot } from "../src/lib/runtime/cpuAdmission";
import { cpuOwnerIdentity, cpuOwnerStatus, cpuOwnerExited } from "../src/lib/runtime/signalSandboxContext";
import { cpuPriorityEnv } from "../src/lib/runtime/cpuPriority";
import { onlineCpuCount } from "../src/lib/runtime/cpuPlacement";
import { realExec } from "../src/lib/workflows/provision";
import { withoutInheritedGate } from "../src/lib/testing/inheritedGateEnv";
import { fixture, legacyGateTree, pathWithoutFlock, queuedTickets, until } from "./gate-slot.queue.fixture";
import { runAdmittedChecks, runSteps } from "./local-gate";
import { createHookFixture, fixtureGitEnv } from "./local-gate.fixture";

test("an expired publication ticket releases the queue before launching a check", async () => {
  const f = fixture();
  try {
    const [command, ...args] = f.command("unexpected");
    const result = await realExec(command!, args, process.cwd(), {
      ...f.env, LLV_GATE_PUBLICATION_ADMIT_BY: "1", LLV_GATE_RUNNER: "off",
    }, { timeoutMs: 10_000 });
    expect(result.code, result.stderr).toBe(76);
    expect(result.stderr).toContain("publication CPU admission expired before checks started");
    expect(f.count()).toBe(0);
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
  } finally { f.close(); }
});

function publicationQueueFixture(lockTimeoutMs?: number) {
  const f = fixture(), minute = 60_000, start = Date.UTC(2030, 0, 1);
  const clock = path.join(f.dir, "clock"), preload = path.join(f.dir, "clock.ts"), bun = path.join(f.dir, "gate-bun");
  const advance = (minutes: number) => {
    fs.writeFileSync(clock + ".next", String(start + minutes * minute));
    fs.renameSync(clock + ".next", clock);
  };
  advance(0);
  fs.writeFileSync(preload, 'import fs from "node:fs"; Date.now = () => Number(fs.readFileSync(process.env.QUEUE_CLOCK!, "utf8"));');
  fs.writeFileSync(bun, '#!/bin/sh\ncase "$1" in */cpu-admission.ts) exec "$QUEUE_BUN" --preload "$QUEUE_PRELOAD" "$@" ;; esac\nexec "$QUEUE_BUN" "$@"\n', { mode: 0o700 });
  const database = path.join(f.dir, "admission.sqlite");
  const q = new CpuAdmissionQueue(database, () => Number(fs.readFileSync(clock, "utf8")), CPU_QUEUE_SPACING_MS,
    CPU_QUEUE_MAX_WAIT_MS, undefined, { status: cpuOwnerStatus, exited: cpuOwnerExited });
  f.db.exec("CREATE TABLE state_rows (collection TEXT, row_key TEXT, value_json TEXT, PRIMARY KEY(collection, row_key))");
  for (const priority of ["high", "low"]) f.db.query("INSERT INTO state_rows VALUES ('tasks', ?, ?)").run("t:" + priority, JSON.stringify({ priority }));
  const owner = cpuOwnerIdentity(process.pid);
  const high = { database, taskIds: ["high"] }, low = { database, taskIds: ["low"] };
  const peer = (name: string, claim = false) => q.check("command:bounded:peer:" + name, claim, owner, claim, high, true);
  const control = new AbortController();
  const head = "a".repeat(40), lane = "waiting-lane";
  const launch = (deadline: number, acceptedHead = head, waitingLane = lane) => realExec("bash", f.command("admitted").slice(1), process.cwd(), {
    ...f.env, ...cpuPriorityEnv(low), DELEGATUS_CPU_PRESSURE: "off", LLV_GATE_RUNNER: "off", LLV_GATE_SLOTS: "1",
    LLV_CPU_ADMISSION_LOCK_TIMEOUT_MS: lockTimeoutMs?.toString(), LLV_GATE_BUN: bun, QUEUE_BUN: process.execPath, QUEUE_PRELOAD: preload, QUEUE_CLOCK: clock,
    LLV_GATE_LANE_ID: waitingLane, LLV_GATE_PUSH_HEAD: acceptedHead, LLV_GATE_PUBLICATION_ADMIT_BY: String(start + deadline * minute),
  }, { timeoutMs: 30_000, signal: AbortSignal.any([control.signal, AbortSignal.timeout(30_000)]) });
  const ticket = () => f.db.query<{ since: number; fifo_seq: number }, []>(
    "SELECT since, fifo_seq FROM tickets WHERE key GLOB 'command:bounded:drained:*' AND priority = 2").get();
  const saved = () => f.db.query<{ since: number; fifo_seq: number }, [string]>(
    "SELECT since, fifo_seq FROM deferred_publications WHERE publication = ?").get(JSON.stringify([lane, head]));
  return { f, q, start, minute, lane, head, advance, launch, peer, ticket, saved, control };
}

test.skipIf(process.platform === "win32")("a publication keeps its FIFO age through a writer lock timeout and two hook expiries", async () => {
  const { f, q, start, minute, lane, head, advance, launch, peer, ticket, saved, control } = publicationQueueFixture(250);
  let running: ReturnType<typeof launch> | undefined;
  try {
    peer("initial");
    running = launch(7);
    await until(() => !!ticket(), 10_000);
    const first = ticket();
    expect(first?.since).toBe(start);
    f.db.exec("BEGIN IMMEDIATE");
    try {
      advance(1);
      const locked = await running;
      expect(locked.code, locked.stderr).toBe(1);
      expect(locked.stderr).toContain("CPU admission queue lock deadline exceeded");
    } finally { f.db.exec("ROLLBACK"); }
    expect(saved()).toEqual(first);
    expect(peer("initial", true)).toBeNull();
    expect(ticket()).toBeNull();
    expect(q.activeGateSlots()).toHaveLength(0);
    peer("first-arrival");
    for (const [from, deadline, departing, next] of [[2, 7, "first-arrival", "second-arrival"], [8, 15, "second-arrival", "third-arrival"]] as const) {
      advance(from);
      running = launch(deadline);
      await until(() => !!ticket(), 10_000);
      expect(ticket()).toEqual(first);
      peer(next);
      advance(deadline);
      const expired = await running;
      expect(expired.code, expired.stderr).toBe(76);
      expect(ticket()).toBeNull();
      expect(saved()).toEqual(first);
      expect(peer(departing, true)).toBeNull();
      expect(q.activeGateSlots()).toHaveLength(0);
      expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    }
    for (const [from, otherHead, otherLane] of [[16, "b".repeat(40), lane], [18, head, "another-lane"]] as const) {
      advance(from);
      running = launch(from + 1, otherHead, otherLane);
      await until(() => !!ticket(), 10_000);
      expect(ticket()?.since).toBe(start + from * minute);
      advance(from + 1);
      expect((await running).code).toBe(76);
    }
    advance(20);
    peer("fourth-arrival");
    expect(peer("third-arrival", true)).toBeNull();
    advance(21);
    running = launch(27);
    const admitted = await running;
    expect(admitted.code, admitted.stderr).toBe(0);
    expect(saved()).toBeNull();
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("admitted\n");
    expect(q.activeGateSlots()).toHaveLength(0);
  } finally { control.abort(); await running; q.close(); f.close(); }
}, 90_000);

test.skipIf(process.platform !== "linux")("a legacy holder timeout preserves the publication ticket for a fresh wrapper", async () => {
  const { f, q, start, advance, launch, peer, ticket, saved, control } = publicationQueueFixture();
  const release = path.join(f.dir, "release"), ready = path.join(f.dir, "holder-ready");
  let holder: ReturnType<typeof realExec> | undefined, running: ReturnType<typeof launch> | undefined;
  try {
    const legacy = legacyGateTree(f.dir), bin = pathWithoutFlock(f.dir);
    fs.rmSync(path.join(bin, "systemctl"), { force: true });
    const env = { ...f.env, PATH: bin, LLV_GATE_BUN: process.execPath, LLV_GATE_RUNNER: "off",
      LLV_GATE_SLOTS: "1", DELEGATUS_CPU_PRESSURE: "off", HOLDER_READY: ready, HOLDER_RELEASE: release };
    withoutInheritedGate(env);
    holder = realExec("/bin/bash", ["scripts/gate-slot.sh", "bash", "-c",
      'touch "$HOLDER_READY"; while [[ ! -f "$HOLDER_RELEASE" ]]; do sleep 0.02; done'],
      legacy, env, { timeoutMs: 30_000, signal: control.signal });
    await until(() => fs.existsSync(ready), 10_000);
    running = launch(30);
    await until(() => !!ticket(), 10_000);
    const first = ticket();
    expect(first?.since).toBe(start);
    // Registration commits before the legacy holder probe. Let the wrapper
    // finish a wait cycle with the holder live before expiring its ticket.
    advance(1);
    await until(() => !!f.db.query("SELECT 1 FROM tickets WHERE fifo_seq = ? AND polled > ?").get(first!.fifo_seq, start), 10_000);
    expect(saved()).toEqual(first);
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    advance(12);
    const expired = await running;
    expect(expired.code, expired.stderr).toBe(75);
    expect(expired.stderr).toContain("Waiting for legacy heavy commands to drain");
    expect(expired.stderr).toContain("legacy heavy-command ownership is unverified");
    expect(ticket()).toBeNull();
    expect(saved()).toEqual(first);
    expect(q.activeGateSlots()).toHaveLength(0);
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    fs.writeFileSync(release, "release");
    expect((await holder).code).toBe(0);
    expect(peer("during-backoff", true)).toBeNull();
    peer("later");
    advance(15);
    running = launch(26);
    await until(() => !!ticket(), 10_000);
    expect(ticket()).toEqual(first);
    advance(20);
    const admitted = await running;
    expect(admitted.code, admitted.stderr).toBe(0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("admitted\n");
    expect(saved()).toBeNull();
  } finally {
    fs.writeFileSync(release, "release");
    control.abort();
    await Promise.allSettled([holder, running]);
    q.close(); f.close();
  }
}, 90_000);

for (const exitCode of [0, 23]) test.skipIf(process.platform === "win32")(`macOS identity workflow admits a loaded runner and preserves command exit ${exitCode}`, async () => {
  const workflow = Bun.YAML.parse(fs.readFileSync(path.join(import.meta.dir, "../.github/workflows/macos-identity.yml"), "utf8")) as {
    jobs: { "darwin-identity": { steps: { env?: Record<string, string> }[] } };
  };
  const step = workflow.jobs["darwin-identity"].steps.find(step => step.env?.PORTABLE_BUN_VERSION);
  expect(step).toBeDefined();
  const f = fixture();
  try {
    const result = await realExec("bash", ["scripts/gate-slot.sh", "bash", "-c", `echo started > "$CPU_QUEUE_OUTPUT"; exit ${exitCode}`], process.cwd(), {
      ...f.env, ...step!.env, LLV_GATE_RUNNER: "off", LLV_GATE_SLOTS: "1",
    }, { signal: AbortSignal.timeout(15_000) });
    expect(result.code, result.stderr).toBe(exitCode);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("started\n");
    expect(result.stderr).not.toContain("Waiting for measured CPU");
    expect(f.count()).toBe(0);
  } finally { f.close(); }
}, 30_000);

for (const hasFlock of [false, true]) test.skipIf(process.platform === "win32")(`a claim failure stops the gate before checks start (flock: ${hasFlock})`, async () => {
  const f = fixture(), bin = path.join(f.dir, "bin"), helper = path.join(f.dir, "helper");
  fs.mkdirSync(bin);
  for (const command of ["date", "mkdir", "dirname", "mktemp", "touch", "rm", "sleep"]) {
    fs.symlinkSync(execFileSync("which", [command], { encoding: "utf8" }).trim(), path.join(bin, command));
  }
  fs.writeFileSync(helper, `#!/bin/bash
case "$2" in
  --reuse-slot) exit 75 ;;
  --watch-wait) echo ready > "$3/ready"; while [[ ! -f "$3/done" ]]; do /bin/sleep 0.01; done; exit 0 ;;
  --lock-fd) exec "$CPU_SLOT_REAL_BUN" "$@" ;;
  --wait) exit 0 ;;
  --claim) echo 'gate-slot: CPU admission queue lock deadline exceeded; checks did not start' >&2; exit 1 ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  try {
    const result = await realExec("/bin/bash", ["scripts/gate-slot.sh", "/bin/bash", "-c", 'echo started > "$CPU_QUEUE_OUTPUT"'], process.cwd(), {
      ...f.env, LLV_GATE_BUN: helper, LLV_GATE_RUNNER: "off", LLV_CPU_WAIT_ROOTS: "[]", LLV_GATE_SLOTS: "1", CPU_SLOT_REAL_BUN: process.execPath,
      PATH: hasFlock ? process.env.PATH : bin,
    }, { timeoutMs: 5000 });
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain("lock deadline exceeded");
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
  } finally { f.close(); }
});

test.each([1, 6])("%i real slot locks stay exclusive while an independent stage starts", async slots => {
  const f = fixture(), controls: AbortController[] = [], pending: Promise<Awaited<ReturnType<typeof realExec>>>[] = [];
  const release = path.join(f.dir, "release");
  const env = { ...f.env, LLV_GATE_SLOTS: String(slots), CPU_SLOT_RELEASE: release };
  const lines = () => fs.existsSync(f.env.CPU_QUEUE_OUTPUT) ? fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8").trim().split("\n") : [];
  const stderr = path.join(f.dir, "last-stderr");
  const q = new CpuAdmissionQueue(path.join(f.dir, "admission.sqlite"));
  const script = 'echo start >> "$CPU_QUEUE_OUTPUT"; while [[ ! -f "$CPU_SLOT_RELEASE" ]]; do sleep 0.02; done; echo end >> "$CPU_QUEUE_OUTPUT"';
  try {
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    for (let index = 0; index <= slots; index++) {
      const control = new AbortController(); controls.push(control);
      const command = ["bash", "scripts/gate-slot.sh", "bash", "-c", script];
      pending.push(Promise.resolve(index === slots
        ? realExec("bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "slot-fixture", ...command], process.cwd(), { ...env, CPU_SLOT_STDERR: stderr }, { timeoutMs: 60_000, signal: control.signal })
        : realExec(command[0]!, command.slice(1), process.cwd(), env, { timeoutMs: 60_000, signal: control.signal })));
      if (index < slots) await until(() => lines().length === index + 1);
    }
    await until(() => fs.existsSync(stderr) && fs.readFileSync(stderr, "utf8").includes(`Waiting for a heavy command slot · all ${slots} busy · waited 0 min`));
    expect(lines()).toEqual(Array.from({ length: slots }, () => "start"));
    for (let slot = 1; slot <= slots; slot++) {
      const probe = Bun.spawnSync(["flock", "-n", path.join(f.dir, `llv-heavy-gate.slot${slot}.lock`), "true"]);
      expect(probe.exitCode).toBe(1);
    }
    // Poll only until the shared spacing permits the stage's real check.
    await until(() => q.check("stage:independent", true) === null);
    expect(lines()).toHaveLength(slots);
    expect(f.db.query("SELECT key FROM stage_admissions").all()).toEqual([{ key: "stage:independent" }]);
    fs.writeFileSync(release, "release");
    const results = await Promise.all(pending);
    expect(results.map(result => result.code), JSON.stringify(results)).toEqual(Array.from({ length: slots + 1 }, () => 0));
    let active = 0, maximum = 0;
    for (const line of lines()) { active += line === "start" ? 1 : -1; maximum = Math.max(maximum, active); expect(active).toBeLessThanOrEqual(slots); expect(active).toBeGreaterThanOrEqual(0); }
    expect(maximum).toBe(slots); expect(active).toBe(0); expect(lines()).toHaveLength(2 * (slots + 1));
  } finally {
    fs.writeFileSync(release, "release"); controls.forEach(control => control.abort());
    await Promise.allSettled(pending); q.close(); f.close();
  }
}, 90_000);

test("gate-slot preserves FIFO and execution time while waiting for load to drop", async () => {
  const f = fixture();
  const pending: Promise<unknown>[] = [];
  try {
    const one = realExec(f.command("one")[0]!, f.command("one").slice(1), process.cwd(), f.env, { timeoutMs: 1000 }); pending.push(Promise.resolve(one));
    await until(() => f.count() === 1);
    const two = realExec(f.command("two")[0]!, f.command("two").slice(1), process.cwd(), f.env, { timeoutMs: 1000 }); pending.push(Promise.resolve(two));
    await until(() => f.count() === 2);
    await Bun.sleep(1200); // longer than either caller's execution budget
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    const results = await Promise.all([one, two]);
    expect(results.map(r => r.code), JSON.stringify(results)).toEqual([0, 0]);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("one\ntwo\n");
    expect(results[1]!.stderr).toContain("2nd");
  } finally { fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n"); f.age(); await Promise.allSettled(pending); f.close(); }
}, 20_000);

for (const [holderHasFlock, entrantHasFlock] of [[false, false], [false, true], [true, false]]) {
  test.skipIf(process.platform !== "linux")(`wrappers share a lifetime cap under pressure (flock: ${holderHasFlock}/${entrantHasFlock})`, async () => {
    const f = fixture(), control = new AbortController();
    const pending: ReturnType<typeof realExec>[] = [];
    const release = path.join(f.dir, "release"), stderr = path.join(f.dir, "entrant-stderr"), holderStderr = path.join(f.dir, "holder-stderr");
    const bin = path.join(f.dir, "bin");
    fs.mkdirSync(bin);
    for (const command of ["bash", "mkdir", "dirname", "sleep", "touch", "rm", "realpath", "mktemp", "systemctl", "systemd-run", "getconf", "uname"]) {
      const executable = Bun.which(command);
      if (executable) fs.symlinkSync(executable, path.join(bin, command));
    }
    const env = (hasFlock: boolean, slots: string) => ({
      ...f.env, PATH: hasFlock ? process.env.PATH : bin, LLV_GATE_BUN: process.execPath, LLV_GATE_RUNNER: "off", LLV_GATE_SLOTS: slots,
      CPU_SLOT_RELEASE: release, CPU_SLOT_STDERR: stderr,
    });
    const output = () => fs.existsSync(f.env.CPU_QUEUE_OUTPUT) ? fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8") : "";
    const log = () => fs.existsSync(stderr) ? fs.readFileSync(stderr, "utf8") : "";
    const last = () => f.db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last;
    const holderEnv = { ...env(holderHasFlock, "1"), CPU_SLOT_STDERR: holderStderr, CPU_SLOT_REAL_BUN: process.execPath };
    if (!holderHasFlock && !entrantHasFlock) {
      // Leave the compatibility row behind after the runner closes. The next
      // real gate must prove the cap lock is free and reclaim the exact row.
      const helper = path.join(bin, "skip-release");
      fs.writeFileSync(helper, '#!/bin/bash\nif [[ "$2" == --release-slot ]]; then exit 70; fi\nexec "$CPU_SLOT_REAL_BUN" "$@"\n', { mode: 0o755 });
      holderEnv.LLV_GATE_BUN = helper;
    }
    try {
      pending.push(realExec("bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "portable-gate", "bash", "scripts/gate-slot.sh", "bash", "-c",
        'echo holder >> "$CPU_QUEUE_OUTPUT"; while [[ ! -f "$CPU_SLOT_RELEASE" ]]; do sleep 0.02; done; echo released >> "$CPU_QUEUE_OUTPUT"; exit 23'],
      process.cwd(), holderEnv, { timeoutMs: 20_000, signal: control.signal }));
      await until(() => f.count() === 1);
      pending.push(realExec("bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "portable-gate", ...f.command("entrant")],
        process.cwd(), env(entrantHasFlock, "2"), { timeoutMs: 20_000, signal: control.signal }));
      await until(() => f.count() === 2);
      expect(output()).toBe("");
      fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
      await until(() => output().includes("holder\n")).catch(() => {
        throw new Error(`holder did not start: ${fs.readFileSync(holderStderr, "utf8")}`);
      });
      const admitted = last();
      await until(() => last() !== admitted || log().includes("Waiting for a heavy command slot · all 1 busy"));
      expect(last(), log()).toBe(admitted);
      expect(output()).toBe("holder\n");
      expect(Bun.spawnSync(["flock", "-n", path.join(f.dir, "llv-heavy-gate.slot1.lock"), "true"]).exitCode).toBe(1);
      fs.writeFileSync(release, "release");
      const results = await Promise.all(pending);
      expect(results.map(result => result.code), log()).toEqual([23, 0]);
      expect(output()).toBe("holder\nreleased\nentrant\n");
      expect(f.count()).toBe(0);
      expect(f.db.query("SELECT key FROM gate_slots").all()).toEqual([]);
    } finally {
      fs.writeFileSync(release, "release");
      control.abort();
      await Promise.allSettled(pending);
      f.close();
    }
  }, 45_000);
}

test.skipIf(process.platform !== "linux")("an older pressure-only head yields to ready bounded gates in FIFO order", async () => {
  const f = fixture(), control = new AbortController();
  const pending: ReturnType<typeof realExec>[] = [];
  const output = () => fs.existsSync(f.env.CPU_QUEUE_OUTPUT) ? fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8") : "";
  try {
    const legacy = legacyGateTree(f.dir);
    const currentPressure = path.join(f.dir, "current-pressure");
    fs.copyFileSync(f.env.LLV_GATE_PSI_FILE, currentPressure);
    for (const [index, word] of ["legacy", "first", "second"].entries()) {
      pending.push(realExec("bash", f.command(word).slice(1), index === 0 ? legacy : process.cwd(),
        { ...f.env, LLV_GATE_SLOTS: "2", LLV_GATE_PSI_FILE: index === 0 ? f.env.LLV_GATE_PSI_FILE : currentPressure },
        { signal: control.signal, timeoutMs: 15_000 }));
      await until(() => f.count() === index + 1);
    }
    const initial = f.db.query<{ key: string }, []>(`SELECT key ${queuedTickets} ORDER BY fifo_seq`).all();
    expect(output()).toBe("");
    fs.writeFileSync(currentPressure, "some avg10=0.00 total=1\n");
    f.age();
    await until(() => output().includes("second\n"), 15_000);
    const current = await Promise.all(pending.slice(1));
    expect(current.map(result => result.code), JSON.stringify(current)).toEqual([0, 0]);
    expect(output()).toBe("first\nsecond\n");
    expect(f.db.query(`SELECT key ${queuedTickets}`).all()).toEqual([initial[0]]);
    expect(fs.readFileSync(f.env.LLV_GATE_PSI_FILE, "utf8")).toContain("avg10=90.00");
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    await until(() => output().includes("legacy\n"), 15_000);
    expect((await pending[0]!).code).toBe(0);
    expect(output()).toBe("first\nsecond\nlegacy\n");
    expect(f.count()).toBe(0);
  } finally { control.abort(); await Promise.allSettled(pending); f.close(); }
}, 45_000);

// Wrappers from #3353 up to #4174 wait with `--wait key pid <queue start>`.
// Managed callers route that call to the installed helper, which must accept
// it and still judge the cap and the FIFO for both protocols.
for (const revision of ["e504afa92c18033d689aeb24fb5bed0cb0719a2f", "2c7e437a553f56d81afa39e71878f60a1e6d73a3"]) test.skipIf(process.platform !== "linux")(
  `a routed ${revision.slice(0, 10)} wrapper runs its command and keeps the cap-one FIFO`, async () => {
    const f = fixture(), control = new AbortController();
    const pending: ReturnType<typeof realExec>[] = [];
    const release = path.join(f.dir, "release");
    const output = () => fs.existsSync(f.env.CPU_QUEUE_OUTPUT) ? fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8") : "";
    const stderr = (word: string) => path.join(f.dir, `${word}.stderr`);
    const diagnostics = () => new Error(["holder", "current", "legacy-entrant"].map(word =>
      `${word}: ${fs.existsSync(stderr(word)) ? fs.readFileSync(stderr(word), "utf8") : ""}`).join("\n"));
    try {
      const legacy = legacyGateTree(f.dir, revision);
      expect(fs.readFileSync(path.join(legacy, "scripts/gate-slot.sh"), "utf8")).toContain('--wait "$queue_key" "$owner_pid" "$queued_at"');
      fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
      const base: NodeJS.ProcessEnv = { ...f.env, LLV_GATE_BUN: process.execPath, LLV_GATE_RUNNER: "off", LLV_GATE_SLOTS: "1", CPU_SLOT_RELEASE: release };
      const env = { ...base, ...installedGateAdmissionEnv(base) };
      expect(env.LLV_GATE_BUN).not.toBe(process.execPath);
      const gate = (word: string, cwd: string, script: string) => realExec("/bin/bash", ["-c", 'exec "$@" 2>"$GATE_STDERR"', word,
        "scripts/gate-slot.sh", "bash", "-c", script], cwd, { ...env, GATE_STDERR: stderr(word) }, { timeoutMs: 30_000, signal: control.signal });
      pending.push(gate("holder", legacy,
        'echo holder >> "$CPU_QUEUE_OUTPUT"; while [[ ! -f "$CPU_SLOT_RELEASE" ]]; do sleep 0.02; done; echo released >> "$CPU_QUEUE_OUTPUT"'));
      await until(() => output() === "holder\n", 10_000, diagnostics);
      pending.push(gate("current", process.cwd(), 'echo current >> "$CPU_QUEUE_OUTPUT"'));
      await until(() => f.count() === 1, 10_000, diagnostics);
      pending.push(gate("legacy-entrant", legacy, 'echo legacy-entrant >> "$CPU_QUEUE_OUTPUT"'));
      await until(() => f.count() === 2, 10_000, diagnostics);
      // Both entrants poll past the shared spacing while the cap-one holder runs.
      const polledAfter = Date.now() + CPU_QUEUE_SPACING_MS + 250;
      await until(() => f.db.query<{ polled: number }, []>(`SELECT MIN(polled) AS polled ${queuedTickets}`).get()!.polled > polledAfter, 10_000, diagnostics);
      expect(output(), diagnostics().message).toBe("holder\n");
      expect(f.count()).toBe(2);
      fs.writeFileSync(release, "release");
      await until(() => output().includes("legacy-entrant\n"), 20_000, diagnostics);
      const results = await Promise.all(pending);
      expect(results.map(result => result.code), diagnostics().message).toEqual([0, 0, 0]);
      expect(output()).toBe("holder\nreleased\ncurrent\nlegacy-entrant\n");
      expect(fs.readFileSync(stderr("holder"), "utf8")).not.toContain("invalid heavy command slot");
      expect(f.count()).toBe(0);
    } finally {
      fs.writeFileSync(release, "release"); control.abort(); await Promise.allSettled(pending); f.close();
    }
  }, 60_000);

for (const legacyHolds of [true, false]) test.skipIf(process.platform !== "linux")(`mixed wrappers wait for a cap-one holder (legacy holds: ${legacyHolds})`, async () => {
  const f = fixture(), control = new AbortController();
  const pending: ReturnType<typeof realExec>[] = [];
  const release = path.join(f.dir, "release"), stderr = path.join(f.dir, "entrant-stderr");
  const log = () => fs.existsSync(stderr) ? fs.readFileSync(stderr, "utf8") : "";
  const last = () => f.db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last;
  try {
    const legacy = legacyGateTree(f.dir);
    if (legacyHolds) fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    const launchEntrant = () => pending.push(realExec("bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "mixed-gate", ...f.command("entrant")],
      legacyHolds ? process.cwd() : legacy, { ...f.env, LLV_GATE_SLOTS: "2", CPU_SLOT_STDERR: stderr }, { timeoutMs: 15_000, signal: control.signal }));
    pending.push(realExec("bash", ["scripts/gate-slot.sh", "bash", "-c", 'echo holder >> "$CPU_QUEUE_OUTPUT"; while [[ ! -f "$CPU_SLOT_RELEASE" ]]; do sleep 0.02; done'],
      legacyHolds ? legacy : process.cwd(), { ...f.env, LLV_GATE_SLOTS: "1", CPU_SLOT_RELEASE: release }, { timeoutMs: 15_000, signal: control.signal }));
    // Queue the legacy entrant before the current holder records its fence.
    // It will be in the highest effective class when its pressure hold lifts.
    if (!legacyHolds) {
      await until(() => f.count() === 1);
      launchEntrant(); await until(() => f.count() === 2);
      fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
      f.age();
    }
    await until(() => fs.existsSync(f.env.CPU_QUEUE_OUTPUT));
    const holderAdmission = last();
    expect(holderAdmission).not.toBeNull();
    if (legacyHolds) { launchEntrant(); await until(() => f.count() === 1); f.age(); }
    // Move past shared spacing so that the active protocol fence is the only
    // reason an otherwise-ready entrant cannot take the second slot.
    await until(() => last() !== holderAdmission ||
      (log().includes(legacyHolds ? "all 1 busy" : "2nd") && f.db.query<{ polled: number }, []>(`SELECT polled ${queuedTickets}`).get()!.polled > holderAdmission! + CPU_QUEUE_SPACING_MS + 250));
    expect(last(), log()).toBe(holderAdmission);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("holder\n");
    expect(f.count()).toBe(1);
    if (!legacyHolds) {
      // Give the real legacy subprocess a recorded owner from another PID
      // namespace. The current wrapper retains its actual kernel slot.
      const fence = f.db.query<{ key: string; owner: string }, []>("SELECT key, owner FROM tickets WHERE key GLOB 'command:gate-active:*'").get()!;
      const owner = JSON.parse(fence.owner);
      owner.bootEpoch = owner.bootEpoch.replace(/:pidns:pid:\[\d+\]$/, ":pidns:pid:[1]");
      expect(cpuOwnerStatus(owner)).toBe("unverified");
      const entrantPoll = () => f.db.query<{ polled: number }, []>(`SELECT polled ${queuedTickets}`).get()?.polled;
      try {
        for (const age of [61_000, 24 * 60 * 60_000 + 1_000]) {
          const changedAt = Date.now();
          f.db.query("UPDATE tickets SET owner = ?, polled = ? WHERE key = ?").run(JSON.stringify(owner), changedAt - age, fence.key);
          await until(() => last() !== holderAdmission || (entrantPoll() ?? 0) > changedAt + 250);
          expect(last(), log()).toBe(holderAdmission);
          expect(f.db.query("SELECT key FROM suspended WHERE key = ?").get(fence.key)).toBeNull();
          expect(f.db.query("SELECT key FROM tickets WHERE key = ?").get(fence.key)).toEqual({ key: fence.key });
          expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("holder\n");
        }
      } finally { f.db.query("UPDATE tickets SET owner = ?, polled = ? WHERE key = ?").run(fence.owner, Date.now(), fence.key); }
    }
    fs.writeFileSync(release, "release");
    await until(() => fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8").includes("entrant\n"), 15_000);
    const results = await Promise.all(pending);
    expect(results.map(result => result.code), log()).toEqual([0, 0]);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("holder\nentrant\n");
    expect(f.count()).toBe(0);
    if (!legacyHolds) expect(f.db.query("SELECT key FROM gate_slots").all()).toEqual([]);
  } finally {
    fs.writeFileSync(release, "release"); control.abort(); await Promise.allSettled(pending); f.close();
  }
}, 45_000);

for (const [kind, title] of [
  ["shell", "a portable legacy holder drains before a current cap-two entrant starts"],
  ["other", "a non-checkout publication lookalike still counts as a legacy holder"],
  ["scripts", "a legacy wrapper running preparation argv without a preparer parent still holds admission"],
  ["admitted", "a legacy wrapper running the admitted pre-push command still holds admission"],
] as const) test.skipIf(process.platform !== "linux")(title, async () => {
  const f = fixture(), control = new AbortController();
  const pending: ReturnType<typeof realExec>[] = [];
  const release = path.join(f.dir, "release"), holderPid = path.join(f.dir, "holder-pid"), stderr = path.join(f.dir, "entrant-stderr");
  const holderStderr = path.join(f.dir, "holder-stderr");
  const bin = pathWithoutFlock(f.dir);
  const env = { ...f.env, PATH: bin, LLV_GATE_BUN: process.execPath, LLV_GATE_RUNNER: "off", DELEGATUS_CPU_PRESSURE: "off",
    CPU_SLOT_RELEASE: release, CPU_SLOT_HOLDER_PID: holderPid };
  if (kind === "shell") {
    withoutInheritedGate(env);
    fs.rmSync(path.join(bin, "systemctl"), { force: true });
  }
  const output = () => fs.existsSync(f.env.CPU_QUEUE_OUTPUT) ? fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8") : "";
  const log = () => fs.existsSync(stderr) ? fs.readFileSync(stderr, "utf8") : "";
  const last = () => f.db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last;
  try {
    const legacy = legacyGateTree(f.dir);
    const hold = 'echo holder >> "$CPU_QUEUE_OUTPUT"; while [[ ! -f "$CPU_SLOT_RELEASE" ]]; do sleep 0.02; done; echo released >> "$CPU_QUEUE_OUTPUT"';
    const directory = kind === "other" ? "other" : "scripts";
    const command = kind === "shell" ? ["bash", "-c", hold] : ["bun", `${directory}/local-gate.ts`, "pre-push",
      kind === "admitted" ? "--admitted" : "--publication-prepare"];
    if (kind !== "shell") {
      execFileSync("git", ["init", "--quiet", legacy], { env: fixtureGitEnv() });
      fs.mkdirSync(path.join(legacy, directory), { recursive: true });
      fs.writeFileSync(path.join(legacy, command[1]!), `const child = Bun.spawn(["bash", "-c", ${JSON.stringify(hold)}]); process.exit(await child.exited);`);
    }
    pending.push(realExec("/bin/bash", ["-c", 'printf "%s\n" "$$" > "$CPU_SLOT_HOLDER_PID"; exec /bin/bash "$@" 2>"$CPU_SLOT_STDERR"',
      "legacy-portable", "scripts/gate-slot.sh", ...command],
      legacy, { ...env, LLV_GATE_SLOTS: "1", CPU_SLOT_STDERR: holderStderr }, { timeoutMs: 25_000, signal: control.signal }));
    await until(() => output() === "holder\n", 10_000).catch(() => {
      throw new Error("legacy holder did not start: " + fs.readFileSync(holderStderr, "utf8"));
    });
    expect(f.count()).toBe(0);
    expect(fs.existsSync(path.join(f.dir, "llv-heavy-gate.slot1.lock"))).toBe(false);
    if (kind === "shell") {
      const pid = fs.readFileSync(holderPid, "utf8").trim();
      expect(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")).toContain("--portable");
    }
    const holderAdmission = last()!;
    expect(holderAdmission).not.toBeNull();
    pending.push(realExec("/bin/bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "mixed-portable", "bash", "scripts/gate-slot.sh", "bash", "-c",
      'read -r pid < "$CPU_SLOT_HOLDER_PID"; if [[ -r /proc/$pid/stat ]] && read -r stat < "/proc/$pid/stat"; then [[ ${stat##*) } == Z\\ * ]] || exit 23; fi; echo entrant >> "$CPU_QUEUE_OUTPUT"'],
      process.cwd(), { ...env, LLV_GATE_SLOTS: "2", CPU_SLOT_STDERR: stderr }, { timeoutMs: 25_000, signal: control.signal }));
    await until(() => last() !== holderAdmission || (
      log().includes("Waiting for legacy heavy commands to drain")
      && (f.db.query<{ polled: number }, []>(`SELECT polled ${queuedTickets}`).get()?.polled ?? 0) > holderAdmission + CPU_QUEUE_SPACING_MS + 250
    ), 10_000);
    expect(last(), log()).toBe(holderAdmission);
    expect(output()).toBe("holder\n");
    fs.writeFileSync(release, "release");
    await until(() => output().includes("entrant\n"), 12_000).catch(() => {
      throw new Error("entrant did not start after release: " + log() + "\nlegacy holder: " + fs.readFileSync(holderStderr, "utf8"));
    });
    const results = await Promise.all(pending);
    expect(results.map(result => result.code), JSON.stringify(results)).toEqual([0, 0]);
    expect(output()).toBe("holder\nreleased\nentrant\n");
    expect(f.count()).toBe(0);
  } finally {
    fs.writeFileSync(release, "release");
    control.abort();
    await Promise.allSettled(pending);
    f.close();
  }
}, 40_000);

test.skipIf(process.platform !== "linux")("a wrapper whose command runs on the gate runner is no legacy holder for a local entrant", async () => {
  const f = fixture(), control = new AbortController();
  const pending: ReturnType<typeof realExec>[] = [];
  const release = path.join(f.dir, "release"), stderr = path.join(f.dir, "entrant-stderr");
  const env = { ...f.env, LLV_GATE_BUN: process.execPath, LLV_GATE_RUNNER: "off", DELEGATUS_CPU_PRESSURE: "off", CPU_SLOT_RELEASE: release };
  const output = () => fs.existsSync(f.env.CPU_QUEUE_OUTPUT) ? fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8") : "";
  const log = () => fs.existsSync(stderr) ? fs.readFileSync(stderr, "utf8") : "";
  try {
    // An earlier admission arms the legacy holder scan; no slot is held now.
    const first = await realExec("bash", f.command("first").slice(1), process.cwd(), env, { timeoutMs: 15_000 });
    expect(first.code, first.stderr).toBe(0);
    expect(f.db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last).not.toBeNull();
    // The current wrapper, whose runner client keeps the command remote.
    const routed = path.join(f.dir, "routed");
    fs.mkdirSync(path.join(routed, "scripts", "gate-runner"), { recursive: true });
    for (const name of ["gate-slot.sh", "cpu-admission.ts"]) fs.symlinkSync(path.resolve("scripts", name), path.join(routed, "scripts", name));
    fs.writeFileSync(path.join(routed, "scripts", "gate-runner", "client.ts"), `import fs from "node:fs";
      fs.appendFileSync(process.env.CPU_QUEUE_OUTPUT, "remote-start\\n");
      while (!fs.existsSync(process.env.CPU_SLOT_RELEASE)) await Bun.sleep(20);
      fs.appendFileSync(process.env.CPU_QUEUE_OUTPUT, "remote-end\\n");`);
    pending.push(realExec("bash", ["scripts/gate-slot.sh", "bash", "-c", "exit 0"], routed,
      { ...env, LLV_GATE_RUNNER: "fixture", NODE_ENV: "production" }, { timeoutMs: 25_000, signal: control.signal }));
    await until(() => output() === "first\nremote-start\n", 10_000, () => new Error("routed wrapper did not start: " + output()));
    pending.push(realExec("/bin/bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "local-entrant", ...f.command("entrant")],
      process.cwd(), { ...env, CPU_SLOT_STDERR: stderr }, { timeoutMs: 25_000, signal: control.signal }));
    await until(() => output().includes("entrant\n"), 10_000, () => new Error("local entrant did not start: " + log()));
    expect(output()).toBe("first\nremote-start\nentrant\n");
    expect(log()).not.toContain("legacy heavy commands");
    fs.writeFileSync(release, "release");
    const results = await Promise.all(pending);
    expect(results.map(result => result.code), JSON.stringify(results)).toEqual([0, 0]);
    expect(output()).toBe("first\nremote-start\nentrant\nremote-end\n");
  } finally {
    fs.writeFileSync(release, "release");
    control.abort();
    await Promise.allSettled(pending);
    f.close();
  }
}, 40_000);

test.skipIf(process.platform !== "linux")("an aged gate respects the strictest active cap after pressure drops", async () => {
  const f = fixture(), control = new AbortController();
  const pending: ReturnType<typeof realExec>[] = [];
  const release = path.join(f.dir, "release"), stderr = path.join(f.dir, "stderr");
  const bin = path.join(f.dir, "bin"), bun = path.join(bin, "gate-bun");
  const stale = path.join(f.dir, "stale-readiness"), refused = path.join(f.dir, "claim-refused");
  fs.mkdirSync(bin);
  // Model a readiness observation that missed the strict cap. Only the wait
  // helper's probe lies. The shell and the fresh claim helper use real locks.
  fs.writeFileSync(path.join(bin, "flock"), `#!/bin/bash
if [[ \${CPU_SLOT_WAIT_PROBE:-} == yes && -f "$CPU_SLOT_STALE" && "$2" == *.slot1.lock ]]; then exit 0; fi
exec "$CPU_SLOT_REAL_FLOCK" "$@"
`, { mode: 0o755 });
  fs.writeFileSync(bun, `#!/bin/bash
if [[ "$2" == --wait ]]; then export CPU_SLOT_WAIT_PROBE=yes; fi
"$CPU_SLOT_REAL_BUN" "$@"
code=$?
if [[ "$2" == --claim && $code == 75 && -f "$CPU_SLOT_STALE" ]]; then
  rm -- "$CPU_SLOT_STALE"
  : > "$CPU_SLOT_REFUSED"
fi
exit "$code"
`, { mode: 0o755 });
  const log = () => fs.existsSync(stderr) ? fs.readFileSync(stderr, "utf8") : "";
  const last = () => f.db.query<{ last: number | null }, []>("SELECT last FROM admission").get()!.last;
  try {
    pending.push(realExec("bash", ["scripts/gate-slot.sh", "bash", "-c", 'echo one >> "$CPU_QUEUE_OUTPUT"; while [[ ! -f "$CPU_SLOT_RELEASE" ]]; do sleep 0.02; done'],
      process.cwd(), { ...f.env, LLV_GATE_SLOTS: "1", CPU_SLOT_RELEASE: release }, { timeoutMs: 20_000, signal: control.signal }));
    await until(() => f.count() === 1);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    f.age();
    await until(() => fs.existsSync(f.env.CPU_QUEUE_OUTPUT));
    const firstAdmission = last();
    expect(firstAdmission).not.toBeNull();
    pending.push(realExec("bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "slot-fixture", ...f.command("two")],
      process.cwd(), {
        ...f.env, LLV_GATE_SLOTS: "2", CPU_SLOT_STDERR: stderr, LLV_GATE_BUN: bun,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, CPU_SLOT_REAL_BUN: process.execPath,
        CPU_SLOT_REAL_FLOCK: Bun.which("flock")!, CPU_SLOT_STALE: stale, CPU_SLOT_REFUSED: refused,
      }, { timeoutMs: 20_000, signal: control.signal }));
    await until(() => f.count() === 1);
    f.age();
    // Wait for the post-spacing decision, whichever result the gate reaches.
    await until(() => log().includes("Waiting for a heavy command slot · all 1 busy") || last() !== firstAdmission);
    expect(last()).toBe(firstAdmission);
    fs.writeFileSync(stale, "");
    await until(() => fs.existsSync(refused) || last() !== firstAdmission);
    expect(last()).toBe(firstAdmission);
    expect(fs.existsSync(refused)).toBe(true);
    await until(() => Bun.spawnSync(["flock", "-n", path.join(f.dir, "llv-heavy-gate.slot2.lock"), "/bin/true"]).exitCode === 0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("one\n");
    expect(f.count()).toBe(1);
    fs.writeFileSync(release, "release");
    const results = await Promise.all(pending);
    expect(results.map(result => result.code), log()).toEqual([0, 0]);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("one\ntwo\n");
    expect(last()! - firstAdmission!).toBeGreaterThanOrEqual(CPU_QUEUE_SPACING_MS);
    expect(f.count()).toBe(0);
  } finally {
    fs.writeFileSync(release, "release");
    control.abort();
    await Promise.allSettled(pending);
    f.close();
  }
}, 30_000);

test("restarted helpers enforce the load limit after the queue bound and retire the ticket", async () => {
  const f = fixture();
  const check = async (mode: "--claim" | "--wait") => {
    const child = Bun.spawn([process.execPath, "scripts/cpu-admission.ts", mode, "command:claim-restart", String(process.pid)], { env: f.env, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stderr).text();
    return { code: await child.exited, output };
  };
  try {
    const refused = await check("--claim");
    expect(refused.code).toBe(75);
    expect(refused.output).toContain("Waiting for measured CPU pressure");
    expect(f.count()).toBe(1);
    f.age();
    expect(await check("--claim")).toEqual(refused);
    const expired = await check("--wait");
    expect(expired.code).toBe(75);
    expect(expired.output).toContain("10-minute admission limit");
    expect(f.db.query("SELECT last FROM admission").get()).toEqual({ last: null });
    expect(f.count()).toBe(0);
    fs.unlinkSync(f.env.LLV_GATE_PSI_FILE);
    expect(await check("--claim")).toEqual({ code: 0, output: "" });
    expect(f.count()).toBe(0);
  } finally { f.close(); }
});

test("publication admission rechecks system load after slot readiness", async () => {
  const f = fixture(), control = new AbortController();
  const helper = path.join(f.dir, "gate-bun"), raised = path.join(f.dir, "load-raised"), refused = path.join(f.dir, "claim-refused");
  fs.unlinkSync(f.env.LLV_GATE_PSI_FILE);
  fs.writeFileSync(helper, `#!/bin/bash
if [[ "$2" == --wait && ! -e "$CPU_SLOT_RAISED" ]]; then
  "$CPU_SLOT_REAL_BUN" "$@" || exit $?
  printf '%s\\n' "$CPU_SLOT_HIGH_LOAD" > "$LLV_GATE_LOADAVG_FILE"
  touch "$CPU_SLOT_RAISED"
  exit 0
fi
if [[ "$2" == --claim && ! -e "$CPU_SLOT_REFUSED" ]]; then
  "$CPU_SLOT_REAL_BUN" "$@"
  code=$?
  if [[ $code == 75 ]]; then touch "$CPU_SLOT_REFUSED"; fi
  exit "$code"
fi
exec "$CPU_SLOT_REAL_BUN" "$@"
`, { mode: 0o755 });
  const log = spyOn(console, "error");
  const pending = runAdmittedChecks(f.command("checked"), process.cwd(), {
    ...f.env, LLV_GATE_BUN: helper, LLV_GATE_LOAD_TARGET: "0.6",
    CPU_SLOT_REAL_BUN: process.execPath, CPU_SLOT_HIGH_LOAD: String(onlineCpuCount() * 0.7),
    CPU_SLOT_RAISED: raised, CPU_SLOT_REFUSED: refused,
  }, null, control.signal);
  const settled = Promise.allSettled([pending]);
  try {
    await until(() => fs.existsSync(refused));
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    expect(f.db.query("SELECT last FROM admission").get()).toEqual({ last: null });
    expect(log).toHaveBeenCalledWith("pre-push: CPU policy: LLV_GATE_LOAD_TARGET=0.6 (1-minute load per online CPU)");
    fs.writeFileSync(f.env.LLV_GATE_LOADAVG_FILE, "0.00\n");
    await pending;
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("checked\n");
    expect(f.count()).toBe(0);
  } finally { control.abort(); await settled; log.mockRestore(); f.close(); }
}, 20_000);

test("a lost slot claim keeps the shell retry pause outside the caller's execution budget", async () => {
  const f = fixture(), controller = new AbortController();
  const bin = path.join(f.dir, "bin"), ready = path.join(f.dir, "claim-ready"), lost = path.join(f.dir, "claim-lost");
  fs.mkdirSync(bin);
  // Readiness observes a free slot; the shell loses its first lock race.
  fs.writeFileSync(path.join(bin, "flock"), '#!/bin/bash\nif [[ "$#" -eq 2 && "$1" == -n && "$2" == 9 && ! -f "$CPU_CLAIM_READY" ]]; then echo lost > "$CPU_CLAIM_LOST"; exit 1; fi\nexit 0\n', { mode: 0o755 });
  const guard = setTimeout(() => controller.abort(), 20_000);
  let pending: ReturnType<typeof realExec> | undefined;
  try {
    pending = realExec("bash", f.command("claimed").slice(1), process.cwd(), {
      ...f.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, CPU_CLAIM_READY: ready, CPU_CLAIM_LOST: lost,
      DELEGATUS_CPU_PRESSURE: "off", LLV_GATE_SLOTS: "1", LLV_GATE_POLL_SECONDS: "4",
    }, { timeoutMs: 3000, signal: controller.signal });
    await until(() => fs.existsSync(lost), 15_000);
    await Bun.sleep(3300);
    fs.writeFileSync(ready, "ready");
    const result = await pending;
    expect(result.code, result.stderr).toBe(0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("claimed\n");
  } finally { clearTimeout(guard); controller.abort(); await Promise.resolve(pending).catch(() => {}); f.close(); }
}, 60_000);

test("a shell's native owner mapping binds the queue ticket to the kernel PID", async () => {
  const f = fixture();
  // This emulates MSYS native PIDs in the test's namespace. A host service
  // cannot use those PIDs: exercise the portable runner with a private stub.
  const bin = path.join(f.dir, "portable-bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  let pending: ReturnType<typeof realExec> | undefined;
  try {
    // MSYS exposes /proc/<shell PID>/winpid. Emulate that file with a distinct
    // live kernel owner; the helper must not record the shell's POSIX PID.
    pending = realExec("bash", ["-c", 'mkdir -p "$LLV_GATE_PROC_ROOT/$$"; printf "%s" "$CPU_NATIVE_OWNER" > "$LLV_GATE_PROC_ROOT/$$/winpid"; exec bash scripts/gate-slot.sh true'], process.cwd(), withoutInheritedGate({
      ...f.env, LLV_GATE_PROC_ROOT: path.join(f.dir, "proc"), CPU_NATIVE_OWNER: String(process.pid), PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    }), { timeoutMs: 6000 });
    await until(() => f.count() === 1);
    const row = f.db.query<{ owner: string }, []>("SELECT owner FROM tickets").get()!;
    expect(JSON.parse(row.owner).pid).toBe(process.pid);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    f.age();
    const result = await pending;
    expect(result.code, result.stderr).toBe(0);
  } finally { fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n"); f.age(); await Promise.resolve(pending).catch(() => {}); f.close(); }
}, 20_000);

/* Queue heads as the incident left them: queued six hours ago and never
   checked since, by an owner the helpers prove dead, one recorded in a PID
   namespace they cannot read, or this live test process. */
function seedHead(f: ReturnType<typeof fixture>, key: string, owner: object) {
  f.db.query("INSERT INTO tickets (key, since, owner) VALUES (?, ?, ?)").run(key, Date.now() - 6 * 3_600_000, JSON.stringify(owner));
}
const interleaved = (word: string) => ["bash", "scripts/gate-slot.sh", "bash", "-c", `echo start-${word} >> "$CPU_QUEUE_OUTPUT"; sleep 0.3; echo end-${word} >> "$CPU_QUEUE_OUTPUT"`];

test("dead and unverifiable owners at the head stop blocking real gates, each with one reason line, one slot holder at a time", async () => {
  const f = fixture(), live = cpuOwnerIdentity(process.pid);
  const pending: ReturnType<typeof realExec>[] = [];
  try {
    seedHead(f, "command:dead-head", { ...live, startIdentity: `${live.pid}:1` });
    seedHead(f, "command:foreign-head", { pid: 4242, startIdentity: "4242:1", bootEpoch: live.bootEpoch!.replace(/pid:\[\d+\]$/, "pid:[1]") });
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    const env = { ...f.env, LLV_GATE_SLOTS: "1" };
    for (const word of ["one", "two"]) pending.push(realExec("bash", interleaved(word).slice(1), process.cwd(), env, { timeoutMs: 15_000 }));
    const results = await Promise.all(pending);
    expect(results.map(r => r.code), JSON.stringify(results)).toEqual([0, 0]);
    const lines = fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8").trim().split("\n");
    expect([[lines[0], lines[1]], [lines[2], lines[3]]].map(pair => pair.map(line => line!.replace(/^(start|end)-/, "")))).toEqual(lines[0] === "start-one" ? [["one", "one"], ["two", "two"]] : [["two", "two"], ["one", "one"]]);
    const stderr = results.map(r => r.stderr).join("\n");
    expect(stderr.match(/removed command:dead-head: its owner process \d+ has exited/g)).toHaveLength(1);
    expect(stderr.match(/passed over command:foreign-head: its owner process 4242 cannot be verified from here and has not checked in for \d+ s/g)).toHaveLength(1);
    expect(f.db.query(`SELECT key ${queuedTickets}`).all()).toEqual([{ key: "command:foreign-head" }]);
  } finally { await Promise.allSettled(pending); f.close(); }
}, 30_000);

for (const lockedSlot of [1, 2]) test.skipIf(process.platform !== "linux")(`an aged gate still waits for a locked slot after pressure drops (slot ${lockedSlot}, cap 1)`, async () => {
  const f = fixture(), control = new AbortController();
  const stderr = path.join(f.dir, "stderr");
  const env = { ...f.env, LLV_GATE_SLOTS: "1", CPU_SLOT_STDERR: stderr };
  const lock = path.join(f.dir, `llv-heavy-gate.slot${lockedSlot}.lock`);
  const holder = Bun.spawn(["flock", lock, "bash", "-c", 'printf "ready\n"; read -r line'], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit", env,
  });
  const reader = holder.stdout.getReader();
  let pending: ReturnType<typeof realExec> | undefined;
  const log = () => fs.existsSync(stderr) ? fs.readFileSync(stderr, "utf8") : "";
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
    pending = realExec("bash", ["-c", 'exec "$@" 2>"$CPU_SLOT_STDERR"', "slot-fixture", ...f.command("aged")],
      process.cwd(), env, { timeoutMs: 20_000, signal: control.signal });
    await until(() => log().includes("Waiting for measured CPU pressure"));
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    f.age();
    try {
      await until(() => log().includes("Waiting for a heavy command slot · all 1 busy"));
    } catch {
      throw new Error(`The aged gate never became ready to take a slot. ${log()}`);
    }
    expect(log()).not.toContain("stalled for");
    expect(f.db.query("SELECT last FROM admission").get()).toEqual({ last: null });
    // The lone ticket is still the ready head. Age its persisted timestamp
    // past the grace while its shell and the held slot stay the same.
    f.db.query("UPDATE tickets SET since = ?").run(Date.now() - CPU_QUEUE_MAX_WAIT_MS - 2 * 60_000);
    await until(() => log().includes("Waiting for a heavy command slot · all 1 busy · stalled for 2 min") || log().includes("waited 12 min"));
    expect(log()).toContain("Waiting for a heavy command slot · all 1 busy · stalled for 2 min");
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    expect(f.count()).toBe(1);
    holder.stdin.write("release\n");
    expect(await holder.exited).toBe(0);
    const result = await pending;
    expect(result.code, log()).toBe(0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("aged\n");
    expect(f.count()).toBe(0);
  } finally {
    control.abort();
    holder.stdin.end();
    await Promise.allSettled([pending, holder.exited]);
    reader.releaseLock();
    f.close();
  }
}, 30_000);

test("a live owner the helpers can verify keeps the head of a real gate's queue", async () => {
  const f = fixture();
  let pending: ReturnType<typeof realExec> | undefined;
  try {
    seedHead(f, "command:live-head", cpuOwnerIdentity(process.pid));
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    pending = realExec("bash", interleaved("waiting").slice(1), process.cwd(), f.env, { timeoutMs: 15_000 });
    await until(() => f.count() === 2);
    await Bun.sleep(1500); // many polls past every bound the head has outlived
    expect(fs.existsSync(f.env.CPU_QUEUE_OUTPUT)).toBe(false);
    expect(f.db.query("SELECT key FROM suspended").all()).toEqual([]);
    f.db.query("DELETE FROM tickets WHERE key = ?").run("command:live-head"); // its owner leaves the queue
    const result = await pending;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain("stalled");
    expect(result.stderr).not.toContain("live-head");
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("start-waiting\nend-waiting\n");
  } finally { await Promise.resolve(pending).catch(() => {}); f.close(); }
}, 30_000);

test.skipIf(process.platform !== "linux")("an admitted parent can finish nested work while a fresh job waits for its only slot", async () => {
  const f = fixture(), controls = [new AbortController(), new AbortController()];
  const pending: Promise<Awaited<ReturnType<typeof realExec>>>[] = [];
  const env = { ...f.env, LLV_GATE_SLOTS: "1", LLV_OWNED_RUN_TIMEOUT_MS: "20000" };
  const ready = path.join(f.dir, "ready"), go = path.join(f.dir, "go");
  const script = `import fs from "node:fs"; import { inheritedCpuSlot } from ${JSON.stringify(path.join(process.cwd(), "src/lib/runtime/cpuAdmission.ts"))}; if (!inheritedCpuSlot()) throw new Error("parent slot was not retained"); fs.writeFileSync(${JSON.stringify(ready)}, process.env.LLV_GATE_SLOT_LEASE!); while (!fs.existsSync(${JSON.stringify(go)})) await Bun.sleep(10); const child = Bun.spawn(${JSON.stringify(f.command("nested"))}, { stdio: ["ignore", "inherit", "inherit"] }); process.exit(await child.exited);`;
  const deadline = setTimeout(() => controls.forEach(c => c.abort()), 6_000);
  try {
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    pending.push(Promise.resolve(realExec("bash", ["scripts/gate-slot.sh", process.execPath, "-e", script], process.cwd(), env, { timeoutMs: 10_000, signal: controls[0]!.signal })));
    await until(() => fs.existsSync(ready));
    pending.push(Promise.resolve(realExec("bash", f.command("fresh").slice(1), process.cwd(), { ...env, LLV_GATE_SLOT_LEASE: "" }, { timeoutMs: 10_000, signal: controls[1]!.signal })));
    await until(() => f.count() === 1);
    fs.writeFileSync(go, "go");
    const results = await Promise.all(pending);
    expect(results.map(r => r.code), JSON.stringify(results)).toEqual([0, 0]);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("nested\nfresh\n");
    expect(inheritedCpuSlot({ ...env, LLV_GATE_SLOT_LEASE: fs.readFileSync(ready, "utf8") })).toBeNull();
  } finally { clearTimeout(deadline); controls.forEach(c => c.abort()); await Promise.allSettled(pending); f.close(); }
}, 20_000);

function gateJobs(f: ReturnType<typeof fixture>) {
  const children: Bun.Subprocess[] = [];
  const jobs: Promise<{ code: number; stdout: string; stderr: string }>[] = [];
  const run = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    const child = Bun.spawn(["bash", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    children.push(child);
    const job = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      .then(([code, stdout, stderr]) => ({ code, stdout, stderr }));
    jobs.push(job);
    return job;
  };
  const marker = (name: string) => path.join(f.dir, name);
  const ready = (name: string) => fs.existsSync(marker(`${name}-ready`));
  const release = (name: string) => fs.writeFileSync(marker(`${name}-release`), "");
  const hold = (name: string, cap: number, extraEnv?: Partial<NodeJS.ProcessEnv>) => run([
    "scripts/gate-slot.sh", "bash", "-c", 'touch "$1"; while [[ ! -f "$2" ]]; do sleep 0.02; done',
    "gate-holder", marker(`${name}-ready`), marker(`${name}-release`),
  ], process.cwd(), { ...f.env, LLV_GATE_SLOTS: String(cap), ...extraEnv });
  const slots = () => f.db.query<{ slot: number; cap: number }, []>("SELECT slot, cap FROM gate_slots ORDER BY slot").all();
  const close = async () => {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.allSettled(jobs);
  };
  return { run, ready, release, hold, slots, close };
}

test.skipIf(process.platform !== "linux")("check-step reuses slot two after env lowers its cap and a fresh gate runs alongside it", async () => {
  const f = fixture(), gates = gateJobs(f), roots: string[] = [];
  try {
    const work = createHookFixture(process.cwd(), roots, false, false, undefined, true);
    work.git("remote", "add", "origin", ".");
    // Start check-step after slot one has drained. Keep its test running
    // until an independent gate proves it can start during the pair.
    fs.writeFileSync(work.writablePath("shims/bun"), `#!/bin/bash
case "$*" in
  'scripts/local-gate.ts check-step touched tests')
    touch "$GATE_FIXTURE_SYNC/outer-ready"
    while [[ ! -f "$GATE_FIXTURE_SYNC/outer-release" ]]; do sleep 0.02; done ;;
esac
exec "$HOOK_BUN" "$@"
`);
    fs.writeFileSync(work.writablePath("example.test.ts"), `
import { test } from "bun:test";
import fs from "node:fs";
test("touched fixture", async () => {
  fs.writeFileSync(${JSON.stringify(path.join(f.dir, "touched-ready"))}, "");
  while (!fs.existsSync(${JSON.stringify(path.join(f.dir, "touched-release"))})) await Bun.sleep(10);
}, 20_000);
`);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    const fill = gates.hold("fill", 6);
    await until(() => gates.ready("fill"));
    const outerState: { result?: Awaited<ReturnType<typeof realExec>> } = {};
    const env = withoutInheritedGate({ ...f.env, ...work.env, LLV_GATE_LOCK_DIR: f.dir, LLV_GATE_SLOTS: "6",
      LLV_GATE_BUN: process.execPath, GATE_FIXTURE_SYNC: f.dir }, { keepSandbox: true });
    const outer = gates.run(["scripts/gate-slot.sh", "env", "LLV_GATE_SLOTS=1", "bun", "scripts/local-gate.ts", "check-step", "touched tests"],
      work.dir, env);
    void outer.then(result => { outerState.result = result; });
    await until(() => gates.ready("outer") || outerState.result !== undefined);
    expect(outerState.result, outerState.result?.stderr).toBeUndefined();
    expect(gates.slots()).toEqual([{ slot: 1, cap: 6 }, { slot: 2, cap: 6 }]);
    gates.release("fill");
    expect((await fill).code).toBe(0);
    expect(gates.slots()).toEqual([{ slot: 2, cap: 6 }]);
    gates.release("outer");
    await until(() => gates.ready("touched") || f.count() !== 0 || outerState.result !== undefined, 15_000)
      .catch(async (error: Error) => {
        await gates.close();
        const result = await outer;
        throw new Error(`${error.message}\n${result.stdout}\n${result.stderr}`);
      });
    expect(outerState.result, outerState.result?.stderr).toBeUndefined();
    expect(f.count(), "the nested check must never submit a ticket").toBe(0);
    expect(gates.slots()).toEqual([{ slot: 2, cap: 6 }]);
    const fresh = gates.hold("fresh", 6);
    await until(() => gates.ready("fresh"));
    expect(gates.slots()).toEqual([{ slot: 1, cap: 6 }, { slot: 2, cap: 6 }]);
    expect(outerState.result).toBeUndefined();
    gates.release("touched");
    const result = await outer;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).toMatch(/head file example\.test\.ts: .*0 failures; complete/);
    expect(gates.slots()).toEqual([{ slot: 1, cap: 6 }]);
    gates.release("fresh");
    expect((await fresh).code).toBe(0);
    expect(gates.slots()).toEqual([]);
  } finally {
    await gates.close();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    f.close();
  }
}, 60_000);

test.skipIf(process.platform !== "linux")("a full narrower cap yields to eligible gates and equal caps keep FIFO", async () => {
  const f = fixture(), gates = gateJobs(f);
  try {
    const pressure = (load: number) => fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, `some avg10=${load}.00 total=1\n`);
    pressure(0);
    const holder = gates.hold("holder", 3);
    await until(() => gates.ready("holder"));
    pressure(90);
    const narrow = gates.hold("narrow", 1);
    await until(() => f.count() === 1);
    const first = gates.hold("first", 2);
    await until(() => f.count() === 2);
    const second = gates.hold("second", 2);
    await until(() => f.count() === 3);
    pressure(0);
    await until(() => gates.ready("first") || gates.ready("second"));
    expect(gates.ready("first")).toBe(true);
    expect(gates.ready("second")).toBe(false);
    expect(gates.ready("narrow")).toBe(false);
    expect(gates.slots()).toEqual([{ slot: 1, cap: 3 }, { slot: 2, cap: 2 }]);
    gates.release("first");
    expect((await first).code).toBe(0);
    await until(() => gates.ready("second"));
    expect(gates.ready("narrow")).toBe(false);
    expect(gates.slots()).toEqual([{ slot: 1, cap: 3 }, { slot: 2, cap: 2 }]);
    gates.release("holder");
    gates.release("second");
    expect((await holder).code).toBe(0);
    expect((await second).code).toBe(0);
    await until(() => gates.ready("narrow"));
    expect(gates.slots()).toEqual([{ slot: 1, cap: 1 }]);
    gates.release("narrow");
    expect((await narrow).code).toBe(0);
    expect(f.count()).toBe(0);
    expect(gates.slots()).toEqual([]);
  } finally { await gates.close(); f.close(); }
}, 45_000);

test.skipIf(process.platform !== "linux")("a prepared publication keeps its age and lifetime cap while waiting for slot one", async () => {
  const f = fixture(), gates = gateJobs(f);
  const pressureOff = { DELEGATUS_CPU_PRESSURE: "off" };
  const tickets = () => f.db.query(`SELECT key, since, fifo_seq ${queuedTickets} ORDER BY fifo_seq`).all();
  try {
    const holder = gates.hold("holder", 6, pressureOff);
    await until(() => gates.ready("holder"));
    const prepared = gates.hold("prepared", 2, { ...pressureOff, LLV_GATE_PUBLICATION_MEMORY_BYTES: "1024" });
    await until(() => f.count() === 1);
    const reservation = tickets();
    const independent = gates.hold("independent", 3, pressureOff);
    await until(() => gates.ready("independent"));
    expect(gates.slots()).toEqual([{ slot: 1, cap: 6 }, { slot: 2, cap: 3 }]);
    expect(gates.ready("prepared")).toBe(false);
    expect(tickets()).toEqual(reservation);

    const next = gates.hold("next-publication", 2, { ...pressureOff, LLV_GATE_PUBLICATION_MEMORY_BYTES: "1024" });
    await until(() => f.count() === 2);
    gates.release("holder");
    expect((await holder).code).toBe(0);
    await until(() => gates.ready("prepared"));
    expect(gates.slots()).toEqual([{ slot: 1, cap: 2 }, { slot: 2, cap: 3 }]);
    expect(gates.ready("next-publication")).toBe(false);
    gates.release("prepared");
    await until(() => gates.ready("next-publication"));
    expect(tickets()).toEqual([]);
    gates.release("next-publication");
    gates.release("independent");
    expect((await Promise.all([prepared, independent, next])).map(result => result.code)).toEqual([0, 0, 0]);
    expect(gates.slots()).toEqual([]);
  } finally { await gates.close(); f.close(); }
}, 30_000);

test.skipIf(process.platform !== "linux")("an overlapping wait probe of an idle cap marker allows the first eligible claim", async () => {
  const f = fixture(), gates = gateJobs(f);
  const marker = path.join(f.dir, "llv-heavy-gate.slot1.cap1.lock");
  const preload = path.join(f.dir, "observe.ts"), gateBun = path.join(f.dir, "gate-bun");
  const verdict = path.join(f.dir, "claim-verdict");
  const env = { ...f.env, CPU_PROBE_ROOT: f.dir, CPU_PROBE_MARKER: marker, CPU_SLOT_REAL_BUN: process.execPath };
  // Pause the real wait helper after its native probe acquires the idle cap
  // marker. The claim helper uses the flock command against the same inode.
  fs.writeFileSync(preload, `import fs from "node:fs";
const close = fs.closeSync;
const root = process.env.CPU_PROBE_ROOT;
fs.closeSync = fd => {
  if (fs.readlinkSync("/proc/self/fd/" + fd) === process.env.CPU_PROBE_MARKER) {
    fs.writeFileSync(root + "/observer-ready", "");
    while (!fs.existsSync(root + "/observer-release")) Bun.sleepSync(10);
  }
  close(fd);
};
`);
  fs.writeFileSync(gateBun, `#!/bin/bash
case "$2" in
  --wait)
    "$CPU_SLOT_REAL_BUN" "$@" || exit $?
    touch "$CPU_PROBE_ROOT/claim-ready"
    while [[ ! -f "$CPU_PROBE_ROOT/claim-release" ]]; do sleep 0.02; done ;;
  --claim)
    code=0; "$CPU_SLOT_REAL_BUN" "$@" || code=$?
    printf '%s\\n' "$code" >> "$CPU_PROBE_ROOT/claim-verdict"
    exit "$code" ;;
  *) exec "$CPU_SLOT_REAL_BUN" "$@" ;;
esac
`, { mode: 0o755 });
  try {
    const holder = gates.hold("holder", 6, { DELEGATUS_CPU_PRESSURE: "off" });
    await until(() => gates.ready("holder"));
    fs.writeFileSync(marker, "");
    const entrant = gates.hold("entrant", 6, { ...env, DELEGATUS_CPU_PRESSURE: "off", LLV_GATE_BUN: gateBun });
    await until(() => gates.ready("claim"));
    void gates.run(["-c", 'exec "$@"', "observer", process.execPath, "--preload", preload, "scripts/cpu-admission.ts",
      "--wait", "command:bounded:drained:observer", String(process.pid)], process.cwd(), { ...env, PATH: pathWithoutFlock(f.dir), LLV_GATE_SLOTS: "6" });
    await until(() => gates.ready("observer"));
    const markerHeld = () => Bun.spawnSync(["flock", "-n", marker, "true"]).exitCode;
    expect(markerHeld()).toBe(1);
    gates.release("claim");
    await until(() => fs.existsSync(verdict) && fs.statSync(verdict).size > 0);
    expect(fs.readFileSync(verdict, "utf8").split("\n")[0]).toBe("0");
    await until(() => gates.ready("entrant"));
    expect(markerHeld()).toBe(1);
    expect(gates.slots()).toEqual([{ slot: 1, cap: 6 }, { slot: 2, cap: 6 }]);
    gates.release("entrant");
    gates.release("holder");
    expect((await Promise.all([entrant, holder])).map(result => result.code)).toEqual([0, 0]);
  } finally {
    gates.release("observer");
    gates.release("claim");
    await gates.close();
    f.close();
  }
}, 30_000);

test("pre-push keeps completed admission waits outside its budget across later steps", async () => {
  const f = fixture();
  let waiting: Promise<unknown> | undefined;
  try {
    waiting = runSteps("pre-push", [{ name: "one", command: f.command("one") }, { name: "two", command: f.command("two") }], {
      root: process.cwd(), deadline: { startedAt: Date.now(), at: Date.now() + 5000 }, logDir: f.dir, say: () => {},
      prepare: (step) => ({ command: step.command, env: f.env }),
    });
    // Native helper startup can be slow on a loaded host. Keep fixture
    // readiness separate from the short execution budget exercised below.
    await until(() => f.count() === 1, 15_000);
    await Bun.sleep(5200);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    await until(() => fs.existsSync(f.env.CPU_QUEUE_OUTPUT), 15_000);
    await until(() => f.count() === 1, 15_000); f.age();
    expect(await waiting).toEqual([]);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("one\ntwo\n");
  } finally { fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n"); f.age(); await waiting?.catch(() => {}); f.close(); }
}, 60_000);

test("pre-push carries fetch admission time into the check deadline", async () => {
  const f = fixture();
  let pending: ReturnType<typeof realExec> | undefined;
  const env: NodeJS.ProcessEnv = { ...f.env, LLV_GATE_SLOT_LEASE: "", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "noreply@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "noreply@example.test" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG") || ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"].includes(key)) delete env[key];
  }
  const remote = path.join(f.dir, "remote.git"), work = path.join(f.dir, "work"), upload = path.join(f.dir, "upload.sh");
  const git = (...args: string[]) => execFileSync("git", args, { env, stdio: "pipe" });
  try {
    git("init", "-q", "-b", "main", work);
    fs.writeFileSync(path.join(work, "note.txt"), "fixture\n");
    git("-C", work, "add", "note.txt");
    git("-C", work, "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture");
    git("clone", "-q", "--bare", work, remote);
    git("-C", work, "remote", "add", "origin", remote);
    fs.writeFileSync(upload, '#!/bin/bash\nexec bash "$CPU_FETCH_GATE" git upload-pack "$@"\n', { mode: 0o755 });
    git("-C", work, "config", "remote.origin.uploadpack", upload);
    const script = `import { fetchMain, runSteps } from ${JSON.stringify(path.join(process.cwd(), "scripts/local-gate.ts"))}; const deadline = { startedAt: Date.now(), at: Date.now() + 2000 }; if (await fetchMain(${JSON.stringify(work)}, deadline.at, deadline) !== "fetched") throw new Error("fetch failed"); await runSteps("pre-push", [{ name: "after fetch", command: ["bash", "-c", 'echo checked > "$CPU_QUEUE_OUTPUT"'] }], { root: ${JSON.stringify(work)}, deadline, logDir: ${JSON.stringify(f.dir)}, say: () => {}, prepare: step => ({ command: step.command, env: process.env }) });`;
    pending = realExec(process.execPath, ["-e", script], process.cwd(), { ...env, CPU_FETCH_GATE: path.join(process.cwd(), "scripts/gate-slot.sh") }, { timeoutMs: 10_000 });
    await until(() => f.count() === 1);
    await Bun.sleep(2500);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    const result = await pending;
    expect(result.code, result.stderr).toBe(0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("checked\n");
  } finally { fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n"); f.age(); await Promise.resolve(pending).catch(() => {}); f.close(); }
}, 20_000);

test("the owned runner keeps a nested queue wait outside its execution deadline", async () => {
  const f = fixture();
  let pending: ReturnType<typeof realExec> | undefined;
  try {
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    // A different pool is a fresh admission; same-pool work retains its
    // parent's existing reservation instead of waiting behind its own slot.
    const script = `import fs from "node:fs"; fs.writeFileSync(process.env.LLV_GATE_PSI_FILE!, "some avg10=90.00 total=1\\n"); const child = Bun.spawn(["bash", "scripts/gate-slot.sh", "bash", "-c", "echo nested > \\\"$CPU_QUEUE_OUTPUT\\\""], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, LLV_GATE_SLOT_LEASE: "", LLV_GATE_LOCK_DIR: ${JSON.stringify(f.dir)} } }); process.exit(await child.exited);`;
    pending = realExec("bash", ["scripts/gate-slot.sh", process.execPath, "-e", script], process.cwd(), { ...f.env, LLV_GATE_LOCK_DIR: path.join(f.dir, "parent-locks"), LLV_OWNED_RUN_TIMEOUT_MS: "1200" }, { timeoutMs: 4000 });
    await until(() => f.count() === 1);
    await Bun.sleep(1600);
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    const result = await pending;
    expect(result.code, result.stderr).toBe(0);
    expect(fs.readFileSync(f.env.CPU_QUEUE_OUTPUT, "utf8")).toBe("nested\n");
  } finally { fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n"); f.age(); await Promise.resolve(pending).catch(() => {}); f.close(); }
}, 20_000);

function simulateActiveAdmissionWait(f: ReturnType<typeof fixture>, durationMs: number) {
  const root = f.env.LLV_GATE_LOCK_DIR!;
  const ledgers = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith("budget-"));
  expect(ledgers.length).toBeGreaterThan(0);
  const interval = JSON.stringify({ start: Date.now() - durationMs, end: Date.now() });
  for (const ledger of ledgers) fs.writeFileSync(path.join(root, ledger.name, "simulated-queue.json"), interval);
}

for (const fails of [false, true]) test(`pre-push credits admission across a supervisor and keeps a real touched test verdict (fails: ${fails})`, async () => {
  const f = fixture();
  let pending: ReturnType<typeof realExec> | undefined;
  const file = path.join(f.dir, "publication.test.ts");
  fs.writeFileSync(file, `import { test, expect } from "bun:test"; test("publication assertion", () => expect(true).toBe(${!fails}));`);
  const gate = path.join(process.cwd(), "scripts/local-gate.ts");
  // Both invocations are real processes. The owned slot supervisor inserts a
  // fresh wait ledger between the caller's ledger and the admitted plan.
  const admitted = `const actualNow = Date.now;
    Date.now = () => actualNow() + 5000;
    const { pushDeadline, runSteps, endHook } = await import(${JSON.stringify(gate)});
    try { await runSteps("pre-push", [{ name: "touched tests", command: [process.execPath, "test", ${JSON.stringify(file)}], group: "push checks" }], {
      root: process.cwd(), deadline: pushDeadline(process.env, Date.now(), true), logDir: ${JSON.stringify(f.dir)},
      prepare: step => ({ command: step.command, env: process.env }) }); } catch (error) { endHook("pre-push", error); }`;
  const caller = `import { runAdmittedChecks, endHook } from ${JSON.stringify(gate)};
    const deadline = { at: Date.now() + 4000, startedAt: Date.now() };
    try { await runAdmittedChecks(["bash", "scripts/gate-slot.sh", process.execPath, "-e", ${JSON.stringify(admitted)}], process.cwd(), process.env, deadline); }
    catch (error) { endHook("pre-push", error); }`;
  try {
    pending = realExec(process.execPath, ["-e", caller], process.cwd(), { ...f.env, LLV_GATE_SLOT_LEASE: "", LLV_CPU_WAIT_ROOTS: "[]" }, { timeoutMs: 20_000 });
    await until(() => f.count() === 1, 15_000);
    simulateActiveAdmissionWait(f, 5000);
    // The queue remains blocked until released. A durable test ledger supplies
    // five seconds of simulated admission wait, and the admitted child clock
    // starts five seconds later. The four-second execution budget therefore
    // expires without the real ledger handoff, with no wall-time delay.
    fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n");
    const result = await pending;
    expect(result.code, result.stderr).toBe(fails ? 1 : 0);
    expect(result.stderr).not.toContain("no verdict within");
    expect(result.stderr).toContain(fails ? "publication assertion" : "touched tests: passed");
  } finally { fs.writeFileSync(f.env.LLV_GATE_PSI_FILE, "some avg10=0.00 total=1\n"); f.age(); await Promise.resolve(pending).catch(() => {}); f.close(); }
}, 60_000);
