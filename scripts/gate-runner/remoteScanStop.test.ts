// A stop that arrives while the client's privacy scan runs: the whole
// command stopped by its caller ends with the signal's code and never runs
// here; the scan process alone ended from outside runs the command here and
// says so; inside a caller with its own deadline the scan ends first, at its
// own budget, and the log names that budget. The scan is held, so only the
// stop or the budget ends it.
import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { instrumentGate, makeHarness, testFile, type Harness } from "./harness.fixture";
import { captureProcessIdentity, processIdentityStatus } from "../../src/lib/processIdentity";
import { signalFixtureIdentity } from "../../src/lib/testing/fixtureProcess";

const linux = process.platform === "linux";
const TIMEOUT = 200_000;
const CLIENT = path.join(import.meta.dir, "client.ts");
const harnesses: Harness[] = [];
afterEach(() => { for (const h of harnesses.splice(0)) h.cleanup(); });
function harness(): Harness { const h = makeHarness(); harnesses.push(h); return h; }

async function until<T>(read: () => T | undefined, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("the awaited state never came");
    await Bun.sleep(50);
  }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Healthy, idle answers to the two probes and nothing else: every case here
 * ends before an upload, so no runner side (and no user manager) is needed. */
function probeStub(h: Harness): string {
  const stub = path.join(h.root, "probe-ssh");
  fs.writeFileSync(stub, `#!/bin/sh
for last; do :; done
case "$last" in
  *manager=ok*) printf 'bun=%s\\ndisk=99999999\\nmanager=ok\\nmain=%s\\nruns=0\\n' '${Bun.version}' '${h.base}' ;;
  *loadavg*) printf 'load=0\\ncpus=16\\n' ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  return stub;
}

/** The client as the wrapper starts it, in a process group of its own. */
function start(h: Harness, argv: string[], extra: Record<string, string> = {}) {
  const decision = path.join(h.root, `decision-${Date.now()}`);
  fs.writeFileSync(decision, "");
  const child = spawn(argv[0]!, argv.slice(1), { cwd: h.fixture, detached: true, stdio: ["ignore", "pipe", "pipe"], env: h.env({ LLV_GATE_RUNNER_DECISION: decision, LLV_GATE_RUNNER_SSH: probeStub(h), ...extra }) });
  // The group's leader, recorded at spawn: a group signal needs this identity alive.
  const leader = captureProcessIdentity(child.pid!);
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk.toString(); });
  child.stdout!.on("data", () => {});
  const exited = new Promise<number | null>(resolve => child.once("close", code => resolve(code)));
  return { child, leader, decision, exited, stderr: () => stderr };
}
const decisions = (h: Harness) => fs.existsSync(path.join(h.cache, "runner-decisions.log")) ? fs.readFileSync(path.join(h.cache, "runner-decisions.log"), "utf8").split("\n").filter(Boolean) : [];

test.if(linux)("a stop sent to the whole command during the scan ends it with 143, never runs it here, and the log names the step, the budget and the callers", async () => {
  const h = harness();
  const gate = instrumentGate(h, { hold: true });
  const file = testFile(h, "stop.test.ts", `test("one", () => expect(1).toBe(1));`);
  const run = start(h, [process.execPath, CLIENT, "bun", "test", file], { LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "150000" });
  const scanning = await until(() => gate.calls()[0]?.pid);
  // As an owned runner's cleanup or a `timeout` does: TERM to the group.
  if (processIdentityStatus(run.leader) === "alive") process.kill(-run.leader.pid, "SIGTERM");
  expect(await run.exited).toBe(143);
  expect(fs.readFileSync(run.decision, "utf8")).toBe("");
  expect(alive(scanning)).toBeFalse();
  const line = decisions(h).at(-1)!.split("\t");
  expect(line[1]).toBe("cancelled");
  expect(line[2]).toMatch(/^SIGTERM reached this command during the privacy scan after \d+ s of its 150 s budget \(LLV_GATE_RUNNER_SCAN_TIMEOUT_MS\); no caller's deadline had come \(callers: .+\)$/);
  expect(line.slice(3)).toEqual(["test", "git"]);
  expect(run.stderr()).not.toContain("running here");
}, TIMEOUT);

test.if(linux)("the scan process ended from outside while the client runs on is no refusal: the command runs here and the log says what ended the scan", async () => {
  const h = harness();
  const gate = instrumentGate(h, { hold: true });
  const file = testFile(h, "outside.test.ts", `test("one", () => expect(1).toBe(1));`);
  const run = start(h, [process.execPath, CLIENT, "bun", "test", file], { LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "150000" });
  const scanning = captureProcessIdentity(await until(() => gate.calls()[0]?.pid));
  expect(signalFixtureIdentity(scanning, "SIGTERM")).toBe(true);
  expect(await run.exited).toBe(0);
  expect(fs.readFileSync(run.decision, "utf8")).toBe("here\n");
  const line = decisions(h).at(-1)!.split("\t");
  expect(line[1]).toBe("here");
  expect(line[2]).toMatch(/^the privacy scan did not finish: the scan process alone was ended by SIGTERM after \d+ s, not by this client \(callers: .+\)$/);
  // Nothing about this tree was cached: the next capture is scanned again.
  const cache = path.join(h.cache, "privacy-cache.json");
  expect(fs.existsSync(cache) ? Object.keys(JSON.parse(fs.readFileSync(cache, "utf8"))) : []).toEqual([]);
}, TIMEOUT);

test.if(linux)("inside a timeout the scan takes half of what is left, ends first at that budget, and the command runs here before the timeout fires", async () => {
  const h = harness();
  instrumentGate(h, { hold: true });
  const file = testFile(h, "bounded.test.ts", `test("one", () => expect(1).toBe(1));`);
  const started = Date.now();
  const run = start(h, ["timeout", "60", process.execPath, CLIENT, "bun", "test", file]);
  expect(await run.exited).toBe(0);
  expect(Date.now() - started).toBeLessThan(60_000);
  expect(fs.readFileSync(run.decision, "utf8")).toBe("here\n");
  const line = decisions(h).at(-1)!.split("\t");
  expect(line[2]).toMatch(/^the privacy scan did not finish: it did not finish within (2\d|30) s \(half of what the enclosing timeout 60 s had left\)$/);
}, TIMEOUT);
