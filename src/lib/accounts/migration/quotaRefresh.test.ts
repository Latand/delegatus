import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { passState, resetPassLedgerForTests } from "@/lib/maintenance/passLedger";
import { quotaRefreshHealth, quotaWorkerExitCode, recordQuotaPass, scheduleQuotaRefresh } from "./quotaRefresh";

/** A worker stand-in. It answers on a microtask, before any timer can fire,
    so no outcome depends on how fast a process starts on a loaded host. */
function fakeWorker(behaviour: { exit?: number; signal?: NodeJS.Signals; honoursTerm?: boolean }, signals: string[]): ChildProcess {
  const child = new EventEmitter() as EventEmitter & { kill(signal: NodeJS.Signals): boolean };
  let closed = false;
  const close = (code: number | null, signal: NodeJS.Signals | null) => {
    if (closed) return;
    closed = true;
    child.emit("close", code, signal);
  };
  child.kill = (signal: NodeJS.Signals) => {
    signals.push(signal);
    if (signal === "SIGKILL") queueMicrotask(() => close(null, "SIGKILL"));
    if (signal === "SIGTERM" && behaviour.honoursTerm) queueMicrotask(() => close(143, null));
    return true;
  };
  if (behaviour.exit !== undefined || behaviour.signal) {
    queueMicrotask(() => close(behaviour.exit ?? null, behaviour.signal ?? null));
  }
  return child as unknown as ChildProcess;
}

async function passes(workers: Parameters<typeof fakeWorker>[0][], options: { durable?: boolean } = {}) {
  const outcomes: Array<{ outcome: string; failedAccounts: number }> = [];
  const signals: string[][] = [];
  let stop = () => {};
  await new Promise<void>(resolve => {
    let started = 0;
    stop = scheduleQuotaRefresh(() => {
      signals.push([]);
      return fakeWorker(workers[started++]!, signals.at(-1)!);
    }, {
      interval: 1, deadline: 1, grace: 1, ownsRelease: () => true,
      record(outcome, duration, failedAccounts) {
        if (options.durable) recordQuotaPass(outcome, duration, failedAccounts);
        outcomes.push({ outcome, failedAccounts });
        if (outcomes.length === workers.length) { stop(); resolve(); }
      },
    });
  });
  return { outcomes, signals };
}

test("the deadline asks the worker to exit, kills it after the grace, and the next pass still runs", async () => {
  const { outcomes, signals } = await passes([{}, { honoursTerm: true }, { exit: 1 }, { exit: 0 }]);
  expect(outcomes.map(pass => pass.outcome)).toEqual(["time-cap", "time-cap", "failed", "done"]);
  expect(signals).toEqual([["SIGTERM", "SIGKILL"], ["SIGTERM"], [], []]);
});

test("a committed pass with failing accounts is done, a kernel kill is a memory cap", async () => {
  const { outcomes } = await passes([{ exit: 64 + 2 }, { signal: "SIGKILL" }, { exit: 137 }, { exit: 64 }, { exit: 64 + 64 }]);
  expect(outcomes).toEqual([
    { outcome: "done", failedAccounts: 2 },
    { outcome: "memory-cap", failedAccounts: 0 },
    { outcome: "memory-cap", failedAccounts: 0 },
    { outcome: "failed", failedAccounts: 0 },
    { outcome: "failed", failedAccounts: 0 },
  ]);
});

test("the worker's exit status names a missing commit before any account count", () => {
  const ok = (failedAccounts: number) => ({ status: "fulfilled" as const, value: { committed: true, failedAccounts } });
  expect(quotaWorkerExitCode([ok(0), ok(0)])).toBe(0);
  expect(quotaWorkerExitCode([ok(1), ok(2)])).toBe(64 + 3);
  expect(quotaWorkerExitCode([ok(500)])).toBe(64 + 63);
  expect(quotaWorkerExitCode([ok(1), { status: "fulfilled", value: { committed: false, failedAccounts: 0 } }])).toBe(1);
  expect(quotaWorkerExitCode([ok(0), { status: "rejected", reason: new Error("busy") }])).toBe(1);
});

test("one account that always fails leaves the refresh healthy; three passes without a commit stall it", async () => {
  resetPassLedgerForTests();
  try {
    const at = Date.now();
    const record = (workers: Parameters<typeof fakeWorker>[0][]) => passes(workers, { durable: true });
    await record([{ exit: 65 }, { exit: 65 }, { exit: 65 }]);
    const healthy = passState("account-quota-refresh");
    expect(healthy).toMatchObject({ failures: 0, notBefore: null, last: { outcome: "done", errors: 1 } });
    expect(quotaRefreshHealth(healthy, at).stalled).toBe(false);
    await record([{ exit: 1 }, {}, { exit: 1 }]);
    const stalled = passState("account-quota-refresh");
    expect(stalled).toMatchObject({ failures: 3, notBefore: null });
    expect(quotaRefreshHealth(stalled, at).stalled).toBe(true);
    await record([{ exit: 0 }]);
    expect(quotaRefreshHealth(passState("account-quota-refresh"), at).stalled).toBe(false);
  } finally { resetPassLedgerForTests(); }
});

test("a scheduler that never recorded a pass is stalled three intervals after it started", () => {
  const empty = { last: null, failures: 0, notBefore: null };
  const started = Date.parse("2026-12-02T03:37:17.000Z");
  expect(quotaRefreshHealth(empty, started + 3 * 60_000, started, 60_000).stalled).toBe(false);
  expect(quotaRefreshHealth(empty, started + 3 * 60_000 + 1, started, 60_000).stalled).toBe(true);
  expect(quotaRefreshHealth(empty, started + 10 * 60_000, undefined, 60_000).stalled).toBe(false);
  const done = { last: { at: new Date(started).toISOString(), outcome: "done" as const, removed: 0, errors: 0 }, failures: 0, notBefore: null };
  expect(quotaRefreshHealth(done, started + 3 * 60_000 + 1, started - 3_600_000, 60_000).stalled).toBe(true);
});

/** A killed process whose new parent has not reaped it yet is dead too. */
const pidAlive = (pid: number) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && fs.existsSync("/proc/self/stat")) return false;
  }
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test.each(["exit", "SIGTERM"])("a wedged Codex app-server group is gone after the quota worker's %s", async ending => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-app-server-"));
  const pidFile = path.join(root, "app-server.pid");
  const refresh = JSON.stringify(fileURLToPath(new URL("./quotaRefresh.ts", import.meta.url)));
  const appServer = JSON.stringify(fileURLToPath(new URL("../codexAppServer.ts", import.meta.url)));
  // Ignores stdin EOF and SIGTERM, and never answers initialize.
  const wedged = "process.on('SIGTERM', () => {}); process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 60000);";
  const worker = `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import { prepareQuotaWorkerProcess } from ${refresh};
    import { CodexAppServerClient } from ${appServer};
    await prepareQuotaWorkerProcess();
    void CodexAppServerClient.start({ home: ${JSON.stringify(root)}, launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1",
      requestTimeoutMs: 600000, protocolProfile: "quota",
      spawn: () => {
        const child = spawn(process.execPath, ["--eval", ${JSON.stringify(wedged)}], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        return child;
      } }).catch(() => {});
    const started = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(pidFile)})) return;
      clearInterval(started);
      console.log("started");
      if (${JSON.stringify(ending)} === "exit") setTimeout(() => process.exit(1), 50);
    }, 10);
    setInterval(() => {}, 60000);
  `;
  const child = spawn(process.execPath, ["--eval", worker], { stdio: ["ignore", "pipe", "inherit"] });
  let pid = 0;
  try {
    expect((await createInterface({ input: child.stdout! })[Symbol.asyncIterator]().next()).value).toBe("started");
    pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(pidAlive(pid)).toBe(true);
    const closed = once(child, "close");
    if (ending === "SIGTERM") child.kill("SIGTERM");
    await closed;
    const deadline = Date.now() + 10_000;
    while (pidAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    expect(pidAlive(pid)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (pid && pidAlive(pid)) try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test.each(["restart", "succession"])("quota ownership recovers after Viewer %s", async transition => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-owner-"));
  const target = path.join(root, "release.json");
  const appoint = (port: string) => {
    fs.writeFileSync(target + ".new", JSON.stringify({ endpoint: `http://127.0.0.1:${port}` }));
    fs.renameSync(target + ".new", target);
  };
  const refresh = JSON.stringify(fileURLToPath(new URL("./quotaRefresh.ts", import.meta.url)));
  const lifecycle = JSON.stringify(fileURLToPath(new URL("../../viewerWorkerLifecycle.ts", import.meta.url)));
  const worker = `
    import { exitWhenViewerOwnershipEnds } from ${lifecycle};
    import { withQuotaRefreshOwnership } from ${refresh};
    exitWhenViewerOwnershipEnds({ releasePollMs: 20 });
    await withQuotaRefreshOwnership(async () => {
      console.log("admitted " + process.env.PORT);
      await new Promise(() => {});
    });
  `;
  const parent = `
    import { scheduleQuotaRefresh, spawnQuotaWorker } from ${refresh};
    scheduleQuotaRefresh(() => spawnQuotaWorker(process.execPath, ["--eval", ${JSON.stringify(worker)}], {}));
    process.stdin.resume();
    process.stdin.once("end", () => process.exit(0));
  `;
  const parents: ChildProcess[] = [];
  const start = (port: string) => {
    const child = spawn(process.execPath, ["--eval", parent], {
      env: { ...process.env, PORT: port, LLV_STATE_DIR: root, LLV_VIEWER_DEPLOY_TARGET: target },
      stdio: ["pipe", "pipe", "inherit"],
    });
    parents.push(child);
    return createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  };
  try {
    appoint("28101");
    expect((await start("28101").next()).value).toBe("admitted 28101");
    if (transition === "succession") {
      // Both contenders still see the same appointment. The first worker
      // acknowledged admission and remains inside the exclusive section.
      const contender = spawn(process.execPath, ["--eval", `
        import { withQuotaRefreshOwnership } from ${refresh};
        try { await withQuotaRefreshOwnership(async () => {}); process.exit(1); }
        catch (error) { process.exit(error.message === "quota refresh is already running" ? 0 : 2); }
      `], { env: { ...process.env, PORT: "28101", LLV_STATE_DIR: root, LLV_VIEWER_DEPLOY_TARGET: target }, stdio: "ignore" });
      expect((await once(contender, "close"))[0]).toBe(0);
    }
    if (transition === "restart") {
      const dead = once(parents[0]!, "exit");
      parents[0]!.kill("SIGKILL");
      await dead;
    }
    appoint("28102");
    expect((await start("28102").next()).value).toBe("admitted 28102");
  } finally {
    for (const child of parents) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const closed = once(child, "close");
      child.stdin?.end();
      await closed;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
