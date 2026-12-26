import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { RuntimeConsumerDeferredError } from "@/lib/runtime/consumers";
import { RuntimeHost } from "./host";
import { RuntimeJournal } from "./journal";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "consumer-drain-"));
  roots.push(root);
  const filename = path.join(root, "events.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  const noop = () => journal.append({ scope: "system:fixture", kind: "fixture.history", payload: {} });
  const effect = (taskId: string) => journal.append({
    scope: "task:fixture", kind: "task.delivery.acked", payload: { taskId, assignmentId: "assignment" },
  });
  return { filename, journal, noop, effect };
}

test("2,000 retained events share commits and serve another request during recovery", async () => {
  const { journal, noop } = fixture();
  const host = new RuntimeHost(journal, { taskDeliveryAcknowledged() { throw new Error("unexpected effect"); } });
  try {
    for (let n = 0; n < 2000; n++) noop();
    // Let the two zero-delay startup maintenance transactions finish first.
    await Bun.sleep(1);
    const exec = spyOn((journal as unknown as { db: Database }).db, "exec");
    const count = () => exec.mock.calls.filter(([sql]) => sql === "COMMIT").length;
    const start = performance.now();
    let last = start, longest = 0;
    const sample = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    };
    const timer = setInterval(sample, 1);
    try {
      const request = new Promise<number>((resolve, reject) => {
        setTimeout(async () => {
          const answer = await host.handle({ id: "during", method: "files-revision" });
          if (answer.ok) resolve(count());
          else reject(new Error("request failed"));
        }, 0);
      });
      const recovered = await host.recoverConsumers();
      sample();
      const elapsed = last - start;
      const commits = count();
      const atResponse = await request;
      console.info("consumer-drain", JSON.stringify({ recovered, commits, atResponse, elapsed, longest }));
      expect(recovered).toBe(2000);
      expect(atResponse).toBeGreaterThan(0);
      expect(atResponse).toBeLessThan(commits);
      expect(commits).toBeLessThanOrEqual(32);
      expect(journal.unconsumedEvents("orchestration")).toEqual([]);
    } finally { clearInterval(timer); exec.mockRestore(); }
  } finally { journal.close(); }
}, 90_000);

test.each(["between", "inside"])("a crash %s batches preserves a landed effect, a hole and the remaining work", async cut => {
  const { filename, journal, noop, effect } = fixture();
  journal.registerConsumer("orchestration");
  const before = noop();
  const landed = effect("landed");
  const tail = Array.from({ length: 160 }, noop);
  const hole = effect("hole");
  const done = effect("already");
  journal.markConsumerCompleted(done.eventId, "orchestration");
  journal.close();
  const log = filename + ".effects";
  const child = Bun.spawn([process.execPath, "-e", `
    import { RuntimeJournal } from "./src/runtime-host/journal";
    import { RuntimeHost } from "./src/runtime-host/host";
    import fs from "node:fs";
    const journal = new RuntimeJournal(process.argv[1]);
    const host = new RuntimeHost(journal, { taskDeliveryAcknowledged(id) {
      if (!journal.consumerCompleted(process.argv[2], "orchestration") ||
          journal.consumerCompleted(process.argv[3], "orchestration")) process.exit(2);
      fs.appendFileSync(process.argv[1] + ".effects", id);
    } });
    if (process.argv[4] === "between") {
      const read = journal.unconsumedEvents.bind(journal);
      let reads = 0;
      journal.unconsumedEvents = (...args) => {
        if (++reads === 2) process.exit(42);
        return read(...args);
      };
    } else {
      const reader = new (await import("bun:sqlite")).Database(process.argv[1], { readonly: true });
      const db = journal.db;
      const query = db.query.bind(db);
      db.query = (sql) => {
        const statement = query(sql);
        if (!sql.includes("INSERT INTO consumer_checkpoints")) return statement;
        return { run(...args) {
          const result = statement.run(...args);
          if (args[0] === process.argv[5]) {
            const count = "SELECT COUNT(*) AS n FROM consumer_checkpoints";
            // The writer has inserted half a page. Only the completed
            // prefix and the previously acknowledged hole are visible.
            if (query(count).get().n !== 35 || reader.query(count).get().n !== 3) process.exit(3);
            process.exit(42);
          }
          return result;
        } };
      };
    }
    await host.recoverConsumers();
  `, filename, before.eventId, landed.eventId, cut, tail[31]!.eventId], { stderr: "inherit" });
  expect(await child.exited).toBe(42);
  const reopened = new RuntimeJournal(filename);
  try {
    const calls = [fs.readFileSync(log, "utf8")];
    const host = new RuntimeHost(reopened, { taskDeliveryAcknowledged(id) { calls.push(id); } });
    expect(reopened.consumerCompleted(landed.eventId, "orchestration")).toBe(true);
    expect(reopened.consumerCompleted(hole.eventId, "orchestration")).toBe(false);
    if (cut === "inside") expect(reopened.unconsumedEvents("orchestration")[0]?.eventId).toBe(tail[0]!.eventId);
    expect(await host.recoverConsumers()).toBe(cut === "inside" ? 161 : 99);
    expect(calls).toEqual(["landed", "hole"]);
    expect(reopened.unconsumedEvents("orchestration")).toEqual([]);
  } finally { reopened.close(); }
});

test("a deferred effect stops the batch after its prefix and survives three refusals", async () => {
  const { journal, noop, effect } = fixture();
  const calls: string[] = [];
  let busy = true;
  const host = new RuntimeHost(journal, { taskDeliveryAcknowledged(id) {
    if (busy) throw new RuntimeConsumerDeferredError("busy");
    calls.push(id);
  } });
  try {
    noop();
    const owed = effect("owed");
    noop();
    effect("later");
    for (const expected of [1, 0, 0, 0]) expect(await host.recoverConsumers()).toBe(expected);
    expect(journal.unconsumedEvents("orchestration")[0]?.eventId).toBe(owed.eventId);
    busy = false;
    expect(await host.recoverConsumers()).toBe(3);
    expect(calls).toEqual(["owed", "later"]);
  } finally { journal.close(); }
});

test("runtime-effect transitions start recovery without another command", async () => {
  const { journal } = fixture();
  const host = new RuntimeHost(journal, { taskDeliveryAcknowledged() {} }, undefined, true);
  try {
    journal.append({ scope: "session:fixture", kind: "session-status", payload: {
      sessionKey: { engine: "claude", sessionId: "fixture" }, hostKind: "claude-broker",
      host: "hosted", turn: "idle", activeTurnId: null, provenance: "structured",
    } });
    const operationId = "fixture-send";
    journal.executeOperation({ kind: "send", operationId, conversationId: "fixture", idempotencyKey: operationId, text: "fixture", policy: "queue" });
    await host.recoverConsumers();
    expect((await host.handle({ id: "receipt", method: "operation-transition", params: { operationId, status: "delivering" } })).ok).toBe(true);
    for (let i = 0; i < 50 && journal.unconsumedEvents("orchestration").length; i++) await Bun.sleep(2);
    expect(journal.unconsumedEvents("orchestration")).toEqual([]);
  } finally { journal.close(); }
});

function appendTask(host: RuntimeHost, taskId: string) {
  return host.handle({ id: taskId, method: "append", params: { event: {
    scope: "task:fixture", kind: "task.delivery.acked", payload: { taskId, assignmentId: "assignment" },
  } } });
}

test("a live append during recovery stays behind a deferred head across restart", async () => {
  const { journal, filename, noop, effect } = fixture();
  const calls: string[] = [];
  const host = new RuntimeHost(journal, { taskDeliveryAcknowledged(id) {
    if (id === "A") throw new RuntimeConsumerDeferredError("busy");
    calls.push(id);
  } });
  try {
    for (let n = 0; n < 64; n++) noop();
    effect("A");
    const during = new Promise<void>(resolve => setImmediate(resolve)).then(() => appendTask(host, "B"));
    expect(await host.recoverConsumers()).toBe(64);
    expect((await during).ok).toBe(true);
    expect(calls).toEqual([]);
    expect(journal.unconsumedEvents("orchestration").map(event => event.payload.taskId)).toEqual(["A", "B"]);
  } finally { journal.close(); }
  const reopened = new RuntimeJournal(filename);
  try {
    const next = new RuntimeHost(reopened, { taskDeliveryAcknowledged(id) { calls.push(id); } });
    expect(await next.recoverConsumers()).toBe(2);
    expect(await next.recoverConsumers()).toBe(0);
    expect(calls).toEqual(["A", "B"]);
  } finally { reopened.close(); }
});

test("each live append answers after its checkpoint while the next consumer is held", async () => {
  const { journal, noop } = fixture();
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const replies: string[] = [];
  const host = new RuntimeHost(journal, { async taskDeliveryAcknowledged(id) {
    const index = id === "A" ? 0 : 1;
    started[index]!.resolve();
    await gates[index]!.promise;
  } });
  for (let n = 0; n < 64; n++) noop();
  const during = new Promise<void>(resolve => setImmediate(resolve)).then(() => Promise.all(
    ["A", "B"].map(async id => {
      const response = await appendTask(host, id);
      replies.push(id);
      expect(response.ok).toBe(true);
    }),
  ));
  const recovery = host.recoverConsumers();
  try {
    await started[0]!.promise;
    expect(replies).toEqual([]);
    gates[0]!.resolve();
    await started[1]!.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(replies).toEqual(["A"]);
    expect(journal.unconsumedEvents("orchestration").map(event => event.payload.taskId)).toEqual(["B"]);
  } finally {
    for (const gate of gates) gate.resolve();
    await Promise.all([during, recovery]);
    journal.close();
  }
  expect(replies).toEqual(["A", "B"]);
});
