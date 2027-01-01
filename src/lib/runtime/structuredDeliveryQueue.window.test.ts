import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { DeliveryProgressStore, readDeliveryProgress } from "./deliveryProgress";
import { UnixRuntimeHostClient } from "./client";

test.each(["viewer", "runtime", "notification", "legacy", "disabled", "idle"])("a waiting send wakes once after a host change or restart (%s)", async restart => {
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
    const file = path.join(root, "progress.sqlite");
    const read = async () => (await client.operationStatus(operationId))?.receipt;
    const wire = path.join(root, "wire");
    const attempts = path.join(root, "attempts");
    if (restart === "disabled" || restart === "legacy" || restart === "idle") {
      if (restart === "legacy") {
        await client.transitionOperation(operationId, "delivering");
        const reason = "claude-native-broker/admission: background-turn";
        await client.transitionOperation(operationId, "queued", { reason });
        expect((await read())?.reason).toBe(reason);
      }
      const viewer = await open(restart);
      const detail = () => readDeliveryProgress([operationId], file).get(operationId)?.detail;
      expect(detail()).toContain("claude-background:");
      expect(fs.existsSync(wire)).toBe(false);
      viewer.send("free");
      if (restart === "idle") {
        for (let i = 0; i < 200 && !detail()?.includes("accept the input"); i++) await Bun.sleep(10);
        expect((await read())?.status).toBe("delivering");
        expect(fs.existsSync(wire)).toBe(false);
        expect(detail()).toBe("waiting for Claude to accept the input");
        viewer.send("write");
        for (let i = 0; i < 200 && !detail()?.includes("written"); i++) await Bun.sleep(10);
        expect(detail()).toBe("input written to Claude, awaiting confirmation");
        expect(fs.readFileSync(wire, "utf8")).toBe(operationId + "\n");
        expect((await read())?.status).toBe("delivering");
        viewer.send("confirm");
      }
      for (let i = 0; i < 200 && (await read())?.status !== "delivered"; i++) await Bun.sleep(10);
      expect(await read()).toMatchObject({ status: "delivered", turnId: restart === "idle" ? operationId
        : "claude-background:" + (restart === "legacy" ? "b" : "a").repeat(64) });
      expect(fs.readFileSync(wire, "utf8")).toBe(operationId + "\n");
      return;
    }
    if (restart === "notification") {
      const initial = (await read())!.revision;
      const seed = new DeliveryProgressStore(file, () => Date.parse("2026-12-01T00:00:00Z"));
      seed.note(operationId, conversationId, { waitReason: "queued" });
      seed.close();
      const db = new Database(file);
      try {
        db.exec(`CREATE TABLE writes (n INTEGER);
          INSERT INTO writes VALUES(0);
          CREATE TRIGGER count_progress AFTER UPDATE ON delivery_progress BEGIN UPDATE writes SET n=n+1; END;
          CREATE TRIGGER count_insert AFTER INSERT ON delivery_progress BEGIN UPDATE writes SET n=n+1; END;`);
      } finally { db.close(); }
      const first = await open("notification");
      for (let i = 0; i < 200 && !(await read())?.reason?.includes("background-turn"); i++) await Bun.sleep(10);
      const refused = await read();
      expect(refused).toMatchObject({ status: "queued", reason: expect.stringContaining("background-turn") });
      await stop(first);
      await stop(runtime);
      await open("runtime");
      const replacement = await open("resumed");
      const persisted = new Database(file, { readonly: true });
      try {
        const updates = persisted.query<{ n: number }, []>("SELECT n FROM writes").get()!.n;
        const revisions = (await read())!.revision - initial;
        const calls = fs.readFileSync(attempts, "utf8").trim().split("\n").length;
        console.info("notification wait", { calls, updates, revisions });
        expect(updates).toBeGreaterThan(0);
        expect(revisions).toBeGreaterThan(0);
        expect(updates + revisions).toBeLessThanOrEqual(10);
        expect(calls).toBeLessThanOrEqual(10);
      } finally { persisted.close(); }
      expect(await read()).toEqual(refused);
      replacement.send("free");
      for (let i = 0; i < 200 && (await read())?.status !== "delivered"; i++) await Bun.sleep(10);
      expect(await read()).toMatchObject({ status: "delivered", turnId: "claude-background:" + "a".repeat(64) });
      expect(fs.readFileSync(attempts, "utf8")).toBe((operationId + "\n").repeat(2));
      expect(fs.readFileSync(path.join(root, "wire"), "utf8")).toBe(operationId + "\n");
      return;
    }
    const follower = "window-follower";
    await client.command({ kind: "send", conversationId, operationId: follower, idempotencyKey: follower, policy: "queue", text: "later" });
    let viewer = await open("viewer");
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
