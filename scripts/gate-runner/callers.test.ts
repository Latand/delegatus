// The callers above the client, the deadlines they keep, and what the privacy
// scan may spend inside them; read from a synthetic /proc.
import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bounds, callers, describe, expired, readCaller, timeoutDuration } from "./callers";
import { isGateInput, reusableText, scanBudget, scanBudgetMs } from "./client";
import { cpuWaitBudget } from "../../src/lib/runtime/cpuAdmissionBudget";
import { acquirePrivacyPublicationSlot } from "../privacy-publication-slot";

const BOOT_SECONDS = 1_800_000_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function proc(): { root: string; add: (pid: number, ppid: number, argv: string[], startedSecondsAfterBoot: number, environ?: string[]) => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-callers-"));
  dirs.push(root);
  fs.writeFileSync(path.join(root, "stat"), `cpu  1 2 3\nbtime ${BOOT_SECONDS}\nprocesses 9\n`);
  return {
    root,
    add: (pid, ppid, argv, started, environ = []) => {
      fs.mkdirSync(path.join(root, String(pid)));
      // comm keeps a space and a parenthesis, as real names can.
      const fields = ["S", ppid, pid, pid, 0, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, 1, 0, started * 100, 0];
      fs.writeFileSync(path.join(root, String(pid), "stat"), `${pid} (${path.basename(argv[0] ?? "x")} (x)) ${fields.join(" ")}\n`);
      fs.writeFileSync(path.join(root, String(pid), "cmdline"), argv.map(arg => `${arg}\0`).join(""));
      fs.writeFileSync(path.join(root, String(pid), "environ"), environ.map(entry => `${entry}\0`).join(""));
    },
  };
}
const at = (seconds: number) => (BOOT_SECONDS + seconds) * 1000;

test("the chain names each caller by its script, and an owned run's allowance comes from its launch record, its environment or the default", () => {
  const p = proc();
  const launch = path.join(p.root, "launch.json");
  fs.writeFileSync(launch, JSON.stringify({ timeoutMs: 600_000, env: { UNRELATED: "never read" } }));
  p.add(40, 30, ["/usr/bin/bash", "/opt/checkout/scripts/gate-slot.sh", "bun", "test", "x.test.ts"], 1_000);
  p.add(30, 20, ["/opt/bun/bin/bun", "/opt/checkout/scripts/owned-runner.ts", "--service", launch], 900);
  p.add(20, 10, ["/opt/bun/bin/bun", "/opt/checkout/scripts/local-gate.ts", "pre-commit"], 800);
  p.add(10, 1, ["/usr/bin/bash"], 100);
  const chain = callers(p.root, 40);
  expect(chain.map(caller => caller.pid)).toEqual([40, 30, 20, 10]);
  expect(chain[1]!.startedAt).toBe(at(900));
  expect(describe(chain)).toBe("gate-slot.sh bun < owned runner < local-gate.ts pre-commit < bash");
  expect(bounds(chain, p.root)).toEqual([{ label: "owned run 600 s", pid: 30, allowanceMs: 600_000, startedAt: at(900), endsAt: at(1_500) }]);

  // The launcher outside the unit carries the allowance in its environment;
  // without one the owned runner's own default applies.
  p.add(50, 1, ["/opt/bun/bin/bun", "/opt/checkout/scripts/owned-runner.ts", "bash", "x"], 2_000, ["HOME=/nowhere", "LLV_OWNED_RUN_TIMEOUT_MS=120000"]);
  p.add(60, 1, ["/opt/bun/bin/bun", "/opt/checkout/scripts/owned-runner.ts", "bash", "x"], 2_000);
  expect(bounds(callers(p.root, 50), p.root)[0]).toMatchObject({ allowanceMs: 120_000, label: "owned run 120 s" });
  expect(bounds(callers(p.root, 60), p.root)[0]).toMatchObject({ allowanceMs: 900_000 });
  // A missing or recycled pid ends the chain instead of failing.
  expect(callers(p.root, 999)).toEqual([]);
  expect(readCaller(p.root, 999)).toBeNull();
});

test.if(process.platform === "linux")("a held private slot leaves the full execution allowance for the scan after admission", async () => {
  const p = proc();
  const budget = cpuWaitBudget({ NODE_ENV: "test", LLV_GATE_LOCK_DIR: p.root });
  const clock = spyOn(Date, "now").mockReturnValue(at(100));
  try {
    const holder = await acquirePrivacyPublicationSlot(budget.env);
    const pending = acquirePrivacyPublicationSlot(budget.env);
    clock.mockReturnValue(at(120));
    holder.release();
    (await pending).release();
    expect(budget.elapsed()).toBe(20_000);
    p.add(30, 1, ["bun", "owned-runner.ts", "--portable"], 100, ["LLV_OWNED_RUN_TIMEOUT_MS=40000"]);
    p.add(40, 30, ["bun", "local-gate.ts"], 100, [`LLV_CPU_WAIT_ROOTS=${budget.env.LLV_CPU_WAIT_ROOTS}`]);
    const chain = callers(p.root, 40);
    const found = bounds(chain, p.root);
    expect(found[0]?.endsAt).toBe(at(160));
    expect(scanBudget({ LLV_GATE_PUSH_DEADLINE: String(at(190)) }, Date.now(), found).ms).toBe(20_000);
    // A hang after the queue closes consumes execution time normally.
    clock.mockReturnValue(at(160));
    expect(expired(bounds(chain, p.root), Date.now())?.pid).toBe(30);
  } finally { clock.mockRestore(); budget.close(); }
});

test("nested runners credit their own waits once after service launch cleanup and preserve a wall timeout", () => {
  const p = proc();
  const outer = cpuWaitBudget({ NODE_ENV: "test", LLV_GATE_LOCK_DIR: p.root });
  const inner = cpuWaitBudget(outer.env);
  try {
    const now = at(1_300);
    const launch = path.join(p.root, "launch.json");
    p.add(10, 1, ["timeout", "90m", "bun"], 100);
    p.add(20, 10, ["bun", "owned-runner.ts", "--service", launch], 100);
    p.add(30, 20, ["bun", "local-gate.ts"], 100, ["LLV_OWNED_RUN_TIMEOUT_MS=5400000", `LLV_CPU_WAIT_ROOTS=${outer.env.LLV_CPU_WAIT_ROOTS}`]);
    p.add(40, 30, ["bun", "owned-runner.ts", "--budget", "3600000", "bun"], 1_200);
    p.add(50, 40, ["bun", "dg-run-step.ts"], 1_200, [`LLV_CPU_WAIT_ROOTS=${inner.env.LLV_CPU_WAIT_ROOTS}`]);
    const interval = (dir: string, name: string, start: number) =>
      fs.writeFileSync(path.join(dir, name + ".json"), JSON.stringify({ start: at(start), end: now, closed: true }));
    interval(outer.directory, "admission", 100);
    interval(outer.directory, "second", 1_200);
    interval(inner.directory, "second", 1_200);
    const chain = callers(p.root, 50);
    const found = bounds(chain, p.root, now);
    expect(found.map(b => b.endsAt - now)).toEqual([3_600_000, 5_400_000, 4_200_000]);
    expect(scanBudget({ LLV_GATE_PUSH_DEADLINE: String(at(5_500)) }, now, found).ms).toBe(1_800_000);
    expect(scanBudget({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "2300" }, now, found).ms).toBe(2_300);
    expect(scanBudget({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "Infinity" }, now).ms).toBe(900_000);
    fs.writeFileSync(path.join(inner.directory, "invalid.json"), "{}");
    expect(bounds(chain, p.root, now)[0]?.endsAt).toBe(at(4_800));
  } finally { inner.close(); outer.close(); }
});

test("a timeout command's duration is read in every form GNU timeout accepts, and anything else is no timeout", () => {
  expect(timeoutDuration(["timeout", "590", "env", "bash"])).toBe(590_000);
  expect(timeoutDuration(["/usr/bin/timeout", "-k", "5", "10m", "bash"])).toBe(600_000);
  expect(timeoutDuration(["timeout", "--signal=KILL", "--preserve-status", "2h", "x"])).toBe(7_200_000);
  expect(timeoutDuration(["timeout", "-s", "INT", "1.5", "x"])).toBe(1_500);
  expect(timeoutDuration(["timeout", "soon", "x"])).toBeNull();
  expect(timeoutDuration(["bash", "-c", "timeout 5 x"])).toBeNull();
  const p = proc();
  p.add(70, 1, ["timeout", "590", "env", "bash", "/opt/checkout/scripts/gate-slot.sh"], 3_000);
  const found = bounds(callers(p.root, 70), p.root);
  expect(found).toEqual([{ label: "timeout 590 s", pid: 70, allowanceMs: 590_000, startedAt: at(3_000), endsAt: at(3_590) }]);
  expect(expired(found, at(3_500))).toBeNull();
  expect(expired(found, at(3_590))).toMatchObject({ label: "timeout 590 s" });
});

test("the scan takes at most half of what the tightest enclosing deadline leaves, under the push budget, and a set budget wins", () => {
  const now = at(10_000);
  const owned = { label: "owned run 900 s", pid: 1, allowanceMs: 900_000, startedAt: now - 300_000, endsAt: now + 600_000 };
  const timeout = { label: "timeout 590 s", pid: 2, allowanceMs: 590_000, startedAt: now - 190_000, endsAt: now + 400_000 };
  expect(scanBudget({}, now)).toEqual({ ms: 15 * 60_000, source: "the default budget" });
  expect(scanBudget({}, now, [owned])).toEqual({ ms: 300_000, source: "half of what the enclosing owned run 900 s had left" });
  expect(scanBudget({}, now, [owned, timeout])).toEqual({ ms: 200_000, source: "half of what the enclosing timeout 590 s had left" });
  expect(scanBudget({ LLV_GATE_PUSH_DEADLINE: String(now + 5 * 60_000) }, now, [owned])).toEqual({ ms: 4 * 60_000, source: "the push deadline less a minute" });
  // A deadline that has nearly come still leaves the scan a short try.
  expect(scanBudget({}, now, [{ ...owned, endsAt: now + 1_000 }]).ms).toBe(10_000);
  expect(scanBudget({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "1000" }, now, [owned])).toEqual({ ms: 1000, source: "LLV_GATE_RUNNER_SCAN_TIMEOUT_MS" });
  expect(scanBudgetMs({}, now)).toBe(15 * 60_000);
});

test("every file the privacy gate imports is a gate input, so a change to any of them starts the pass ledger afresh", () => {
  const repository = path.resolve(import.meta.dir, "..", "..");
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const queue = [path.join(repository, "scripts", "privacy-publication-gate.ts")];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const entry of transpiler.scanImports(fs.readFileSync(file, "utf8"))) {
      if (!entry.path.startsWith(".")) continue;
      const target = path.resolve(path.dirname(file), entry.path);
      const found = [target, `${target}.ts`, `${target}.tsx`, path.join(target, "index.ts")].find(candidate => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
      if (found) queue.push(found);
    }
  }
  const closure = [...seen].map(file => path.relative(repository, file).split(path.sep).join("/"));
  expect(closure.length).toBeGreaterThan(5);
  expect(closure.filter(name => !isGateInput(name))).toEqual([]);
  for (const name of ["scripts/privacy-known-value-fingerprints.json", "package.json", "bun.lock"]) expect(isGateInput(name)).toBeTrue();
  for (const name of ["scripts/gate-runner/client.ts", "src/lib/privacyish.ts", "docs/privacy-notes.md"]) expect(isGateInput(name)).toBeFalse();
});

test("only plain text no media signature could claim, outside the vendored tree, is reusable", () => {
  const text = (value: string) => Buffer.from(value, "latin1");
  expect(reusableText("src/a.ts", text("import x from"))).toBeTrue();
  expect(reusableText("docs/a.md", text(""))).toBeTrue();
  expect(reusableText("docs/a.md", text("\t# Title\r\n"))).toBeTrue();
  for (const [name, head] of [
    ["a.png", text("abc")], ["a.svg", text("<svg")], ["Dockerfile", text("FROM x")], ["vendor/telegram-mcp/a.ts", text("x")],
    ["a.ts", text("BM6 header")], ["a.txt", text("ID3 tag")], ["a.json", text("RIFF....WAVE")], ["a.md", text("GIF89a")],
    ["a.txt", text("MM\0*")], ["a.txt", text("xxxxftypisom")], ["a.md", Buffer.from("Привіт")], ["a.txt", Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  ] as [string, Buffer][]) expect(reusableText(name, head)).toBeFalse();
});
