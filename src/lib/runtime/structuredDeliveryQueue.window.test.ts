import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { UnixRuntimeHostClient } from "./client";

test.each(["viewer", "runtime", "notification"])("a waiting send wakes once across restarts (%s)", async restart => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "queue-restart-"));
  const launch = (role: string, ready: PromiseWithResolvers<void>) =>
    Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/windowRestart.ts"), role, root], {
      stderr: "inherit", stdout: "ignore",
      ipc(message) { if (message === "ready") ready.resolve(); },
      onExit(_process, code) { ready.reject(new Error("worker exited before startup: " + code)); },
    });
  const children = new Set<ReturnType<typeof launch>>();
  const open = async (role: string) => {
    const ready = Promise.withResolvers<void>();
    const child = launch(role, ready);
    children.add(child);
    await ready.promise;
    return child;
  };
  const stop = async (child: Awaited<ReturnType<typeof open>>) => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    children.delete(child);
  };
  try {
    const runtime = await open("runtime");
    const client = new UnixRuntimeHostClient(path.join(root, "host.sock"));
    const conversationId = "window-session";
    await client.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "claude", sessionId: "fixture" }, hostKind: "claude-broker",
      host: "hosted", turn: "running", activeTurnId: "running", capabilities: { steer: false, structuredAttention: true },
    } });
    const operationId = "window-waiter";
    await client.command({ kind: "send", conversationId, operationId, idempotencyKey: operationId, policy: "queue", text: "waiting" });
    if (restart === "notification") {
      const first = await open("notification");
      const read = async () => (await client.operationStatus(operationId))?.receipt;
      for (let i = 0; i < 200 && !(await read())?.reason?.includes("background-turn"); i++) await Bun.sleep(10);
      const refused = await read();
      expect(refused).toMatchObject({ status: "queued", reason: expect.stringContaining("background-turn") });
      await stop(first);
      await stop(runtime);
      await open("runtime");
      const replacement = await open("notification");
      expect(await read()).toEqual(refused);
      replacement.send("free");
      for (let i = 0; i < 200 && (await read())?.status !== "delivered"; i++) await Bun.sleep(10);
      expect(await read()).toMatchObject({ status: "delivered", turnId: "running" });
      expect(fs.readFileSync(path.join(root, "attempts"), "utf8")).toBe(operationId + "\n");
      expect(fs.readFileSync(path.join(root, "wire"), "utf8")).toBe(operationId + "\n");
      return;
    }
    const follower = "window-follower";
    await client.command({ kind: "send", conversationId, operationId: follower, idempotencyKey: follower, policy: "queue", text: "later" });
    let viewer = await open("viewer");
    const read = async () => (await client.operationStatus(operationId))?.receipt;
    const queued = await read();
    expect(queued).toMatchObject({ status: "queued", reason: "input-window-full" });
    if (restart === "viewer") {
      await stop(viewer);
      viewer = await open("viewer");
    } else {
      await stop(runtime);
      await open("runtime");
    }
    expect(await read()).toEqual(queued);
    expect((await client.operationStatus(follower))?.receipt).toMatchObject({
      status: "queued", reason: "input-window-full", revision: 2,
    });
    const fenced = await client.transitionOperation(follower, "failed", { reason: "recipient gone" },
      { requirePristineAdmission: true, fromStatuses: ["queued"] });
    expect(fenced.receipt.status).toBe("failed");
    await expect(client.transitionOperation(follower, "delivering")).rejects.toThrow();
    viewer.send("free");
    for (let i = 0; i < 200 && (await read())?.status !== "delivered"; i++) await Bun.sleep(10);
    expect(await read()).toMatchObject({ status: "delivered", turnId: "running" });
    expect(fs.readFileSync(path.join(root, "wire"), "utf8")).toBe(operationId + "\n");
  } finally {
    await Promise.all([...children].map(stop));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
