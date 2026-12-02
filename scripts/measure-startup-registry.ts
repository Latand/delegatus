import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeHostClient } from "@/lib/runtime/client";

// Run "seed" once, then "run" with a fresh state directory for each sample.
// The writer and both revisions use the same private temp root and seed.
const tmp = fs.realpathSync(os.tmpdir());
const state = fs.realpathSync(process.env.LLV_STATE_DIR ?? "");
if (!process.env.LLV_STATE_DIR || !state.startsWith(tmp + path.sep)) {
  throw new Error("measurement requires a private state directory below TMPDIR");
}
const seed = path.join(tmp, "startup-measurement-seed");
const database = "agent-registry.sqlite";
const filename = path.join(state, database);
const action = process.argv[2];

if (action === "seed") {
  fs.mkdirSync(seed, { mode: 0o700 });
  const { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } = await import("@/lib/agent/registryPerformanceDataset");
  const fixture = buildRegistryPerformanceDataset(seed, scaledRegistryPerformanceShape(0.35), { sessionsRoot: path.join(seed, "sessions") });
  fs.writeFileSync(path.join(seed, "writer-key"), fixture.activeEntryKeys[0]!);
  console.log(JSON.stringify({ rows: fixture.rows, archived: fixture.coldRows, hosts: fixture.workers.length, bytes: fixture.payloadBytes }));
} else if (action === "write") {
  const db = new Database(filename, { readwrite: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    const key = fs.readFileSync(path.join(seed, "writer-key"), "utf8");
    const update = db.query<{ row_key: string }, [string, string]>(`UPDATE registry_rows
      SET value_json=json_set(value_json,'$.updatedAt',?) WHERE collection='entries' AND row_key=? RETURNING row_key`);
    for (let i = 0; i < 9; i++) {
      if (i) await Bun.sleep(20);
      if (update.get(new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), key)?.row_key !== key) throw new Error("missing writer row");
      if (!i) {
        console.log("ready");
        if ((await Bun.stdin.text()).trim() !== "start") throw new Error("startup signal missing");
      }
    }
    console.log(Date.now());
  } finally { db.close(); }
} else if (action === "run") {
  if (fs.readdirSync(state).length) throw new Error("measurement requires empty state");
  fs.copyFileSync(path.join(seed, database), filename, fs.constants.COPYFILE_EXCL);
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  const digest = hash.digest("hex");
  const [{ AgentRegistry }, { adoptStructuredHostsAtStartup }, { savePipelines }, { RuntimeJournal }, { bindStructuredDeliveryQueue }] = await Promise.all([
    import("@/lib/agent/registry"), import("@/lib/runtime/startup"), import("@/lib/pipelines/store"),
    import("@/runtime-host/journal"), import("@/lib/runtime/structuredDeliveryController"),
  ]);
  savePipelines([]);
  const registry = new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const journal = new RuntimeJournal(path.join(state, "runtime.sqlite"), { structuredHosts: true });
  const client = {
    readSession: async identity => journal.readSession(identity),
    snapshot: async () => journal.snapshot(),
    append: async event => journal.append(event),
    command: async command => journal.executeOperation(command),
    operationStatus: async id => journal.operationResult(id),
    effectBatch: async (kinds, after) => journal.effectBatch(100, kinds, after),
    transitionOperation: async (id, status, details) => journal.transitionOperation(id, status, details),
  } as RuntimeHostClient;
  try {
    await registry.prepareReadOnlySnapshot();
    const writer = Bun.spawn([process.execPath, import.meta.path, "write"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    try {
      const reader = writer.stdout.getReader();
      const first = await reader.read();
      if (new TextDecoder().decode(first.value).trim() !== "ready") throw new Error("writer did not invalidate the warm registry");
      const startedAt = Date.now();
      const start = performance.now();
      writer.stdin.write("start");
      writer.stdin.end();
      let previous = start, maxGap = 0;
      const sample = () => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - previous);
        previous = now;
      };
      const timer = setInterval(sample, 1);
      try {
        // Exercise the real startup pass and transcript reader, with engine
        // launches disabled and no external runtime endpoint.
        await adoptStructuredHostsAtStartup({ registry, client, orchestratorSeats: () => [],
          adopt: async () => [], adoptClaude: async () => [], schedule: () => ({}) });
        sample();
        const wallMs = performance.now() - start;
        clearInterval(timer);
        const finishedAt = Date.now();
        const lastWriteAt = Number(new TextDecoder().decode((await reader.read()).value).trim());
        if (await writer.exited !== 0 || !(lastWriteAt >= startedAt && lastWriteAt <= finishedAt)) {
          throw new Error("concurrent write workload did not complete inside startup");
        }
        console.log(JSON.stringify({ runtime: Bun.version, sha256: digest, writes: 9, wallMs, maxGapMs: maxGap }));
      } finally { clearInterval(timer); }
    } finally { if (writer.exitCode === null) writer.kill(); await writer.exited; }
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    journal.close();
    registry.close();
  }
} else throw new Error("choose seed or run");
