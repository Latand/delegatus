import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { scheduleQuotaRefresh } from "./quotaRefresh";

test("the scheduler reaps a hung worker and retries a failed pass", async () => {
  const outcomes: string[] = [];
  let started = 0;
  let stop = () => {};
  try {
    await new Promise<void>(resolve => {
      stop = scheduleQuotaRefresh(() => spawn(process.execPath, ["--eval", [
        "setInterval(() => {}, 60000)", "process.exit(1)", "process.exit(0)",
      ][started++]!], { stdio: "ignore" }), {
        interval: 1, deadline: 1500, ownsRelease: () => true,
        record(outcome) {
          outcomes.push(outcome);
          if (outcomes.length === 3) { stop(); resolve(); }
        },
      });
    });
    expect(outcomes).toEqual(["time-cap", "failed", "done"]);
    expect(started).toBe(3);
  } finally { stop(); }
}, 10_000);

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
