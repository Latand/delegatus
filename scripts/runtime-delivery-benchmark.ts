/** Isolated transport/delivery benchmark; run through gate-slot.sh. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { deliveryFixtureHash } from "./runtime-delivery-fixture";
import { DeliveryProgressStore } from "../src/lib/runtime/deliveryProgress";
import { journalVerdict, sendReceiptFor } from "../src/lib/runtime/sendSettlement";
import { StructuredSendRefusedError } from "../src/lib/runtime/engineHost";
import type { QueueEntry } from "../src/lib/runtime/engineHost";
import type { StructuredDeliveryHost } from "../src/lib/runtime/structuredDeliveryController";
import type { StructuredHostRetirementReport } from "../src/lib/runtime/structuredHostRetirement";
import { createHash } from "node:crypto";
import { RuntimeJournal } from "../src/runtime-host/journal";
import { RuntimeHost } from "../src/runtime-host/host";
import { serveRuntimeHost } from "../src/runtime-host/socket";
import { UnixRuntimeHostClient } from "../src/lib/runtime/client";
async function effectPages(client: UnixRuntimeHostClient) {
  if (fs.existsSync(new URL("../src/lib/runtime/deliveryEffectPages.ts", import.meta.url))) {
    const { DeliveryEffectPages } = await import("../src/lib/runtime/deliveryEffectPages");
    return new DeliveryEffectPages(client, () => {});
  }
  return { read: (kinds?: readonly string[], after = 0) => client.effectBatch(kinds, after) };
}
import { FakeEngineHost, createFakeDeliveryLedger } from "../src/lib/runtime/fixtures/fakeEngineHost";
const root = process.env.LLV_STATE_DIR!;
if (!root) throw new Error("private LLV_STATE_DIR required");
fs.mkdirSync(root, { recursive: true });
const endpoint = path.join(root, "bench.sock");
process.env.LLV_RUNTIME_HOST_SOCKET = endpoint;
process.env.LLV_RUNTIME_JOURNAL = path.join(root, "journal.sqlite");
const measurementCounters = () => ({ nativeHostVisits: 0, guardHostVisits: 0, keyedHostReads: 0,
  wakeCallbacks: 0, recipientWakes: 0, journalLists: 0 });

async function readChildJson<T>(args: string[], directory: string): Promise<T> {
  const child = Bun.spawn([process.execPath, ...args], { env: { ...process.env, LLV_STATE_DIR: directory },
    stdout: "pipe", stderr: "inherit" });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`measurement child exited with ${code}`);
  return JSON.parse(output.trim().split("\n").at(-1)!);
}

async function actuate(client: UnixRuntimeHostClient, fleet: number) {
  const [{ AgentRegistry, normalizeRegistry }, { bindStructuredDeliveryQueue }, { captureProcessIdentity },
    { hostControlFactsFromHealth }, { handleRuntimeCommand }, { NextRequest }, { enqueueStructuredMessage },
    { kickStructuredDeliveryQueue }] = await Promise.all([
    import("../src/lib/agent/registry"), import("../src/lib/runtime/structuredDeliveryController"),
    import("../src/lib/processIdentity"), import("../src/lib/agentState/control"), import("../src/lib/runtime/http"),
    import("next/server"), import("../src/lib/runtime/structuredMessageDelivery"), import("../src/lib/runtime/structuredDeliverySignal"),
  ]);
  const identity = captureProcessIdentity(process.pid);
  const engines = ["codex", "claude", "copilot", "antigravity"] as const;
  const kinds = ["codex-app-server", "claude-broker", "copilot-acp", "antigravity-acp"] as const;
  const hosts: StructuredDeliveryHost[] = [];
  const recipients: string[] = [];
  const entries: Record<string, unknown> = {}, conversations: Record<string, unknown> = {};
  const initial = await new FakeEngineHost().health();
  const timing = Object.freeze({ slowRecipient: 250, idle: 60_000, sample: 50, normal: 30_000, lostNative: 10_000, missing: 2_000 });
  const script: unknown[] = [["timing", timing], ["initial-health", initial]];
  const destination = path.join(root, "destination.ndjson");
  const calls = new Map<string, number>();
  const admitted = new Map<string, number>();
  const targets = new Map<string, string>();
  const landed = new Map<string, string>();
  const arrivals = new Map<string, number>();
  const settled = new Map<string, number>();
  const confirmedAt = new Map<string, number>();
  const transition = client.transitionOperation.bind(client);
  client.transitionOperation = async (...args) => {
    const result = await transition(...args);
    const { operationId, receipt } = result;
    if (!admitted.has(operationId)) return result;
    const verdict = journalVerdict(receipt.status, receipt.reason);
    const now = performance.now();
    if (verdict?.state === "delivered" && !confirmedAt.has(operationId)) confirmedAt.set(operationId, now);
    if (!settled.has(operationId) && (verdict?.state === "delivered" && landed.get(operationId) === targets.get(operationId)
      || verdict?.disposition === "lost" && !landed.has(operationId))) settled.set(operationId, now);
    return result;
  };
  const progressFile = path.join(root, "progress.sqlite");
  const progress = new DeliveryProgressStore(progressFile);
  const originalCommand = client.command.bind(client);
  let lostAcceptance = false;
  client.command = async (...args) => {
    const result = await originalCommand(...args);
    if (args[0].operationId === "lost-acceptance" && !lostAcceptance) {
      lostAcceptance = true;
      throw new Error("fixture lost journal acknowledgement");
    }
    return result;
  };

  for (let i = 0; i < fleet; i++) {
    const engine = engines[i % 4]!;
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
    const key = { engine, sessionId: id };
    const conversationId = `conversation_benchmark_${i}`;
    const artifactPath = i % 4 < 2 ? path.join(root, id + ".jsonl") : path.join(root, id, "events.jsonl");
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, "");
    const health = { ...initial, sessionKey: id, endpoint: "fixture:" + id, pid: identity.pid, processStartIdentity: identity.startIdentity };
    entries[`${engine}:${id}`] = { key, artifactPath, cwd: root, accountId: "default", status: "idle", host: null, claimEpoch: 1,
      claimOwner: `structured-host:${JSON.stringify(identity)}`, pendingAction: null, updatedAt: "2026-10-16T00:00:00Z",
      structuredHost: { kind: kinds[i % 4], endpoint: health.endpoint, process: identity, eventCursor: 0, writerClaimEpoch: 1,
        activeTurnRef: null, pendingAttention: [], activeFlags: [] } };
    conversations[conversationId] = { id: conversationId, engine, turn: { state: "idle", source: "assistant", terminalAt: null },
      generations: [{ id, engine, accountId: "default", path: artifactPath, launchProfile: { cwd: root } }] };
    recipients.push(conversationId);
    const host = new FakeEngineHost(createFakeDeliveryLedger(), health);
    const send = host.send.bind(host);
    hosts.push({ key, host: Object.assign(host, { onStateChange: () => () => {}, agentControlState: () => hostControlFactsFromHealth(health),
      async send(entry: QueueEntry) {
        calls.set(entry.id, (calls.get(entry.id) ?? 0) + 1);
        if (entry.id === "terminal-unsent") throw new StructuredSendRefusedError("fixture refused before destination");
        if (entry.id === "missing-destination") throw new Error("fixture native outcome unavailable");
        if (entry.id === "slow-recipient") await Bun.sleep(timing.slowRecipient);
        const seen = host.ledger.receipts.has(entry.id);
        const receipt = await send(entry);
        if (!seen) {
          fs.appendFileSync(destination, JSON.stringify([entry.id, conversationId]) + "\n");
          landed.set(entry.id, conversationId);
          const at = performance.now();
          arrivals.set(entry.id, at);
          if (confirmedAt.has(entry.id) && targets.get(entry.id) === conversationId) settled.set(entry.id, at);
        }
        if (entry.id === "lost-native" && !seen) throw new Error("fixture lost native acknowledgement");
        return receipt;
      } }) });
  }
  const filename = path.join(root, "registry.json");
  const seed = normalizeRegistry({ version: 2, entries, conversations, receipts: {} });
  fs.writeFileSync(filename, JSON.stringify(seed));
  const normalizedSeed = JSON.parse(JSON.stringify(seed, (key, value) => {
    if (key === "process" && value?.pid === identity.pid && value.startIdentity === identity.startIdentity
      && value.bootEpoch === identity.bootEpoch) return { ...value, pid: 1, startIdentity: "fixture-process", bootEpoch: "fixture-boot" };
    if (value === `structured-host:${JSON.stringify(identity)}`) return "structured-host:fixture-process";
    if (typeof value === "string" && (value === root || value.startsWith(root + path.sep))) return "fixture-root" + value.slice(root.length);
    return value;
  }));
  const db = new Database(path.join(root, "journal.sqlite"), { readonly: true });
  const journalSeed = (() => {
    try {
      return db.transaction(() => ({
        sessions: db.query("SELECT kind, id, state_json FROM entities ORDER BY kind, id").all(),
        receipts: db.query("SELECT request_json, receipt_json FROM operations ORDER BY event_seq, operation_id").all(),
        events: db.query("SELECT scope, revision, kind, payload_json FROM events ORDER BY seq").all(),
        effects: db.query("SELECT id, kind, payload_json, state FROM outbox ORDER BY event_seq, id").all(),
        nativeQueue: db.query("SELECT entry_id, state_json FROM native_queue_entries ORDER BY entry_id").all(),
      }))();
    } finally { db.close(); }
  })();
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename: path.join(root, "registry.sqlite") });
  let counts = measurementCounters();
  const measure = (key: keyof typeof counts) => { counts[key]++; };
  const stats = () => client.append({ scope: "system:benchmark", kind: "item", payload: {} }) as Promise<{ effectReads: number }>;
  const bind = () => {
    script.push(["bind"]);
    return bindStructuredDeliveryQueue(hosts, { registry, client, measure, progress, recover: async () => null });
  };
  const admit = (operationId: string, conversationId: string) => {
    if (!admitted.has(operationId)) {
      admitted.set(operationId, performance.now());
      targets.set(operationId, conversationId);
    }
    const body = { operationId, conversationId, text: "Benchmark message", policy: "queue", idempotencyKey: operationId };
    script.push(["admit", body]);
    return handleRuntimeCommand(new NextRequest("http://localhost/api/runtime/send", { method: "POST",
      headers: { host: "localhost", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify(body) }),
      "send", { enabled: () => true, structuredEnabled: () => true, registry: () => registry, client: () => client,
        enqueue: (request, dependencies) => enqueueStructuredMessage(request, { ...dependencies, recover: async () => null }), kick: kickStructuredDeliveryQueue });
  };
  type Pair = [id: string, recipient: string];
  const observer = () => {
    const samples: { atMs: number; oldestId: string | null; oldestUndeliveredAt: string | null; ageMs: number }[] = [];
    const sample = async (pairs: Pair[]) => {
      const outstanding = new Map([...targets].filter(([id]) => !settled.has(id)));
      for (const [id, recipient] of pairs) outstanding.set(id, recipient);
      const rows = await Promise.all([...outstanding].map(async ([id, recipient]) => {
        const journal = await client.operationStatus(id, { currentRetryLeaf: true }).catch(() => null);
        const receipt = journal?.receipt;
        const verdict = journalVerdict(receipt?.status ?? null, receipt?.reason);
        const registryReceipt = sendReceiptFor(registry.deliverySnapshotForOperation(id), id);
        const actual = landed.get(id);
        const confirmed = actual === recipient && (confirmedAt.has(id) || verdict?.state === "delivered" || registryReceipt?.state === "delivered");
        const unsent = !actual && (verdict?.disposition === "lost" || registryReceipt?.state === "failed" && !registryReceipt.duplicateRisk);
        const disposition = confirmed ? "confirmed" : unsent ? "terminal-unsent"
          : actual || verdict?.disposition === "unverified" || registryReceipt?.duplicateRisk ? "unverified" : "awaiting-destination";
        const now = performance.now();
        if ((confirmed || unsent) && !settled.has(id)) settled.set(id, now);
        const admittedAt = admitted.get(id)!;
        return { id, recipient, destination: actual ?? null, admittedAt, durableAdmissionAt: registryReceipt?.acceptedAt ?? receipt?.admittedAt ?? null, arrivedAt: arrivals.get(id) ?? null,
          disposition, journalStatus: receipt?.status ?? null, registryState: registryReceipt?.state ?? null,
          outstanding: !confirmed && !unsent, ageMs: (settled.get(id) ?? now) - admittedAt,
          drainMs: confirmed || unsent ? settled.get(id)! - admittedAt : null, nativeWrites: calls.get(id) ?? 0 };
      }));
      const oldest = rows.filter(row => row.outstanding).sort((a, b) => a.admittedAt - b.admittedAt || a.id.localeCompare(b.id))[0];
      const atMs = performance.now();
      samples.push({ atMs, oldestId: oldest?.id ?? null, oldestUndeliveredAt: oldest ? new Date(performance.timeOrigin + oldest.admittedAt).toISOString() : null, ageMs: oldest?.ageMs ?? 0 });
      const byId = new Map(rows.map(row => [row.id, row]));
      return pairs.map(([id]) => byId.get(id)!);
    };
    const wait = async (pairs: Pair[], budgetMs: number) => {
      script.push(["wait", pairs, budgetMs]);
      const until = performance.now() + budgetMs;
      let rows = await sample(pairs);
      while (rows.some(row => row.outstanding) && performance.now() < until) {
        await Bun.sleep(timing.sample);
        rows = await sample(pairs);
      }
      return rows;
    };
    return { sample, wait, samples };
  };
  const summarize = (rows: Awaited<ReturnType<ReturnType<typeof observer>["sample"]>>) => {
    const oldest = rows.filter(row => row.outstanding).sort((a, b) => a.admittedAt - b.admittedAt || a.id.localeCompare(b.id))[0];
    const peak = rows.toSorted((a, b) => b.ageMs - a.ageMs)[0];
    return { oldestId: oldest?.id ?? null, oldestUndeliveredAt: oldest ? new Date(performance.timeOrigin + oldest.admittedAt).toISOString() : null, oldestAgeMs: oldest?.ageMs ?? 0,
      peakId: peak?.id ?? null, peakAdmittedAt: peak?.admittedAt ?? null, maxUndeliveredAgeMs: peak?.ageMs ?? 0,
      outstanding: rows.filter(row => row.outstanding).length,
      byDisposition: Object.fromEntries(["confirmed", "terminal-unsent", "unverified", "awaiting-destination"]
        .map(kind => [kind, rows.filter(row => row.disposition === kind).length])),
      drainMs: oldest || !rows.length ? null : Math.max(...rows.map(row => row.admittedAt + row.drainMs!)) - Math.min(...rows.map(row => row.admittedAt)) };
  };
  try {
    await bind();
    const before = await stats();
    counts = measurementCounters();
    const emptyStart = performance.now();
    script.push(["idle", timing.idle]);
    await Bun.sleep(timing.idle);
    const empty = { ...counts, elapsedMs: performance.now() - emptyStart, effectRpc: (await stats()).effectReads - before.effectReads };
    counts = measurementCounters();
    const sparseStart = performance.now();
    const admissionStats = await stats();
    const observed = observer();
    const sparsePairs: Pair[] = [];
    for (let i = 0; i < 64; i++) {
      const operationId = `sparse-${i}`;
      const conversationId = recipients[i % fleet]!;
      const pair: Pair = [operationId, conversationId];
      sparsePairs.push(pair);
      const admission = admit(operationId, conversationId);
      await observed.sample([pair]);
      const response = await admission;
      if (!response.ok) throw new Error(`admission ${operationId} returned ${response.status}`);
      await observed.wait([pair], timing.normal);
    }
    const writes: Pair[] = fs.existsSync(destination) ? fs.readFileSync(destination, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    const distinct = new Set(writes.map(([id]) => id));
    const resends = [...calls.values()].reduce((sum, count) => sum + count - 1, 0);
    const sparseRows = await observed.sample(sparsePairs);
    const sparse = { ...counts, elapsedMs: performance.now() - sparseStart, effectRpc: (await stats()).effectReads - admissionStats.effectReads,
      destinations: distinct.size, resends, duplicateAppends: writes.length - distinct.size, ...summarize(sparseRows),
      rows: sparseRows, samples: observed.samples.slice(), hostVisitsPerDelivery: (counts.nativeHostVisits + counts.guardHostVisits) / distinct.size,
      wakesPerDelivery: counts.wakeCallbacks / distinct.size };
    if (distinct.size && (!sparse.recipientWakes || !sparse.keyedHostReads || !sparse.journalLists || !sparse.wakeCallbacks)) {
      throw new Error("delivery measurements missing");
    }
    const scenarios = [];
    for (const scenario of ["same-recipient", "slow-recipient", "handover", "writer-refusal", "lost-acceptance", "lost-native", "double-wake", "terminal-unsent", "missing-destination"]) {
      const pairs: [string, string][] = [[scenario, recipients[scenario === "lost-native" ? 2 : 0]!]];
      if (scenario === "same-recipient") pairs.push(["second-action", recipients[0]!]);
      if (scenario === "slow-recipient") pairs.push(["fast-recipient", recipients[1]!]);
      script.push(["scenario", scenario, pairs]);
      counts = measurementCounters();
      const start = performance.now();
      const before = await stats();
      const sampleStart = observed.samples.length;
      const lock = scenario === "writer-refusal" ? new Database(progressFile) : null;
      let refused = false;
      try {
        if (lock) { script.push(["lock-progress"]); lock.exec("BEGIN IMMEDIATE"); }
        const submitting = Promise.all(pairs.map(([id, recipient]) => admit(id, recipient)));
        if (scenario === "double-wake") await Promise.all([0, 1].map(() => {
          script.push(["wake", recipients[0]]);
          return kickStructuredDeliveryQueue(true, recipients[0]);
        }));
        await observed.sample(pairs);
        const responses = await submitting;
        if (responses.some(response => !response.ok) && scenario !== "lost-acceptance") throw new Error(`admission refused in ${scenario}`);
        if (lock) {
          progress.note(scenario, recipients[0]!, { waitReason: "dispatching" });
          refused = !progress.flush();
        }
      } finally { if (lock) { script.push(["unlock-progress"]); lock.exec("ROLLBACK"); lock.close(); } }
      if (scenario === "writer-refusal" && (!refused || !progress.flush())) throw new Error("progress refusal or recovery missing");
      if (scenario === "handover") await bind();
      if (scenario === "lost-acceptance" || scenario === "handover") await admit(scenario, recipients[0]!);
      const rows = await observed.wait(pairs, scenario === "lost-native" ? timing.lostNative : scenario === "missing-destination" ? timing.missing : timing.normal);
      const resends = pairs.reduce((total, [id]) => total + Math.max(0, (calls.get(id) ?? 0) - 1), 0);
      scenarios.push({ scenario, ...counts, effectRpc: (await stats()).effectReads - before.effectReads,
        resends, progressRefused: refused, lostAcceptance, elapsedMs: performance.now() - start,
        ...summarize(rows), destinations: rows, samples: observed.samples.slice(sampleStart) });
    }
    const retirementRoot = path.join(root, "retirement");
    fs.mkdirSync(retirementRoot);
    const { report, fixtureHash } = await readChildJson<{ report: StructuredHostRetirementReport; fixtureHash: string }>(
      [path.join(import.meta.dir, "../src/lib/runtime/structuredHostRetirement.paging.fixture.ts"), "paging", "--paired-inputs"], retirementRoot);
    if (!/^[a-f0-9]{64}$/.test(fixtureHash)) throw new Error("missing retirement workload fingerprint");
    script.push(["retirement", fixtureHash]);
    const refusals: Record<string, number> = {};
    for (const refusal of report.refused) refusals[refusal.clause] = (refusals[refusal.clause] ?? 0) + 1;
    const errors = [];
    if (distinct.size !== 64 || writes.length !== 64 || resends || sparse.outstanding || sparse.byDisposition.confirmed !== 64) errors.push("sparse delivery");
    for (const row of scenarios) {
      if (row.resends || row.scenario === "lost-acceptance" && !row.lostAcceptance) errors.push(row.scenario);
      const first = row.destinations[0]!;
      let valid = row.byDisposition.confirmed === row.destinations.length;
      if (row.scenario === "terminal-unsent") valid = row.byDisposition["terminal-unsent"] === 1;
      if (row.scenario === "missing-destination") valid = first.outstanding && first.destination === null && first.nativeWrites === 1;
      if (row.scenario === "lost-native") valid = first.destination === first.recipient && first.nativeWrites === 1
        && (first.disposition === "confirmed" || first.outstanding && first.drainMs === null);
      if (!valid) errors.push(row.scenario + " disposition");
    }
    const finalRows = await observed.sample([...targets]);
    return { fleet, empty, sparse, scenarios, final: { ...summarize(finalRows), rows: finalRows }, errors, sampleIntervalMs: timing.sample, clockOriginMs: performance.timeOrigin, fixtureHash: deliveryFixtureHash(normalizedSeed, journalSeed, script),
      retirement: { examined: report.evaluated, refusals, unknown: report.refused.filter(row => row.undetermined).length,
        changed: report.refused.filter(row => row.changed).length, confirmedStops: report.retired.length,
        naturalExits: report.gone?.length ?? 0, pendingCleanup: report.failed.length } };
  } finally { await bindStructuredDeliveryQueue([], { registry, client: null }); client.transitionOperation = transition; progress.close(); registry.close(); }
}

if (process.argv.includes("--actuate")) {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const repetitions: Awaited<ReturnType<typeof actuate>>[] = [];
  for (const fleet of [56, 4096]) for (let trial = 0; trial < 5; trial++) {
    const directory = fs.mkdtempSync(path.join(root, "trial-"));
    try { repetitions.push(await readChildJson<Awaited<ReturnType<typeof actuate>>>([import.meta.path, "--actuate-trial", String(fleet)], directory)); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
  const summary = [56, 4096].map(fleet => {
    const rows = repetitions.filter(row => row.fleet === fleet);
    const distribution = (values: number[]) => {
      values.sort((a, b) => a - b);
      return { min: values[0], median: values[2], max: values.at(-1) };
    };
    return { fleet, sparseMs: distribution(rows.map(row => row.sparse.elapsedMs)),
      visitsPerDelivery: distribution(rows.map(row => row.sparse.hostVisitsPerDelivery)),
      wakesPerDelivery: distribution(rows.map(row => row.sparse.wakesPerDelivery)),
      maxUndeliveredAgeMs: distribution(rows.map(row => row.sparse.maxUndeliveredAgeMs)) };
  });
  console.log(JSON.stringify({ sha, summary, repetitions }));
  if (repetitions.some(row => row.errors.length)) process.exitCode = 1;
} else if (process.argv.includes("--host")) {
  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  const host = new RuntimeHost(journal, undefined, undefined, true);
  let connections = 0, effectReads = 0, effectBytes = 0;
  const server = serveRuntimeHost(endpoint, { handle: async (request, options) => {
    const start = performance.now();
    const response = await host.handle(request, options);
    if (request.method === "effect-batch") { effectReads++; effectBytes += Buffer.byteLength(JSON.stringify(response.result)); }
    if (request.method === "append") response.result = { handlerMs: performance.now() - start, connections, effectReads, effectBytes };
    return response;
  } });
  server.on("connection", () => { connections++; });
  server.once("listening", () => process.stdout.write("ready\n"));
  process.on("SIGTERM", () => { server.close(); journal.close(); process.exit(0); });
} else {
  const child = Bun.spawn([process.execPath, import.meta.path, "--host"], { stdout: "pipe", stderr: "inherit" });
  try {
    const reader = child.stdout.getReader();
    await reader.read(); reader.releaseLock();
    const client = new UnixRuntimeHostClient(endpoint);
    if (process.argv.includes("--actuate-trial")) {
      console.log(JSON.stringify(await actuate(client, Number(process.argv.at(-1)))));
    } else await transportBenchmark(client);
  } finally { child.kill("SIGTERM"); await child.exited; }
}

async function transportBenchmark(client: UnixRuntimeHostClient) {
  const [{ AgentRegistry }, { emptyLaunchProfile }, { bindStructuredDeliveryQueue }, { kickStructuredDeliveryQueue }, { enqueueStructuredMessage }, { handleRuntimeCommand }, { NextRequest }, { captureProcessIdentity }] = await Promise.all([
    import("../src/lib/agent/registry"), import("../src/lib/accounts/migration/contracts"), import("../src/lib/runtime/structuredDeliveryController"), import("../src/lib/runtime/structuredDeliverySignal"), import("../src/lib/runtime/structuredMessageDelivery"), import("../src/lib/runtime/http"), import("next/server"), import("../src/lib/processIdentity"),
  ]);
  const quantile = (values: number[], p: number) => values.toSorted((a,b)=>a-b)[Math.ceil(values.length*p)-1]!;
  const trials = [];
  for (let trial = 0; trial < 3; trial++) {
    const observed: number[] = [], handler: number[] = [];
    let rpcConnections = 0;
    const connectionsAtStart = (await client.append({ scope: "system:benchmark", kind: "item", payload: {} }) as { connections: number }).connections;
    for (let index = 0; index < 100; index++) {
      const start = performance.now();
      const reply = await client.append({ scope: "session:benchmark", kind: "session-status", payload: { conversationId: "benchmark", sessionKey: { engine: "codex", sessionId: "benchmark-session" }, hostKind: "codex-app-server", host: "hosted", turn: "idle", activeTurnId: null } }) as { handlerMs: number; connections: number };
      observed.push(performance.now() - start); handler.push(reply.handlerMs); rpcConnections = reply.connections - connectionsAtStart;
    }
    const ledger = createFakeDeliveryLedger();
    const sessionId = ["00000000", "0000", "4000", "8000", String(trial + 1).padStart(12, "0")].join("-");
    const artifactPath = path.join(root, `${sessionId}.jsonl`);
    fs.writeFileSync(artifactPath, "");
    const registry = new AgentRegistry(path.join(root, `registry-${trial}.json`));
    const profile = emptyLaunchProfile({ cwd: root });
    registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: "default", launchProfile: profile, turn: { state: "idle", source: "assistant", terminalAt: null }, observedAt: "2026-10-16T00:00:00.000Z" }]);
    const conversation = registry.conversationForPath(artifactPath)!;
    if (conversation.generations.at(-1)?.id !== sessionId) throw new Error("fixture native identity was not preserved");
    const identity = captureProcessIdentity(process.pid);
    const key = { engine: "codex" as const, sessionId };
    const initial = await new FakeEngineHost().health();
    const engine = Object.assign(new FakeEngineHost(ledger, { ...initial, sessionKey: sessionId, pid: identity.pid, processStartIdentity: identity.startIdentity }), { onStateChange: () => () => {} });
    registry.upsert({ key, artifactPath, cwd: root, accountId: "default", launchProfile: profile, status: "idle", host: null,
      structuredHost: { kind: "codex-app-server", endpoint: initial.endpoint, process: identity, eventCursor: 0, protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] }, claimEpoch: 1, claimOwner: "benchmark-owner", pendingAction: null });
    await bindStructuredDeliveryQueue([{ key, host: engine }], { registry, client, watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0, settlementSweepMs: 0, recover: async () => null });
    const deliveries: Record<string, number[]> = { idle: [], busy: [] };
    for (const mode of ["idle", "busy"] as const) {
      for (let index=0; index<20; index++) {
        const operationId = `benchmark-${trial}-${mode}-${index}`;
        const start = performance.now();
        const admission = handleRuntimeCommand(new NextRequest("http://localhost/api/runtime/send", { method: "POST", headers: { host: "localhost", "content-type": "application/json", "sec-fetch-site": "same-origin" }, body: JSON.stringify({ operationId, conversationId: conversation.id, text: "benchmark message", policy: "queue", idempotencyKey: operationId }) }), "send", { enabled: () => true, structuredEnabled: () => true, registry: () => registry, client: () => client, enqueue: (request, dependencies) => enqueueStructuredMessage(request, { ...dependencies, recover: async () => null }), kick: kickStructuredDeliveryQueue });
        // A send starts immediately before a two-second CPU slice. All time
        // from ingress, including admission, counts toward engine arrival.
        if (mode === "busy") {
          const until = performance.now()+2000;
          while (performance.now()<until) { /* intentional benchmark load */ }
        }
        const response = await admission;
        if (!response.ok) throw new Error(`operator admission refused: ${response.status} ${JSON.stringify(await response.json())}`);
        await kickStructuredDeliveryQueue();
        if (ledger.writes.at(-1)?.id !== operationId) throw new Error("engine did not receive original operation");
        deliveries[mode].push(performance.now()-start);
      }
    }
    await bindStructuredDeliveryQueue([], { registry, client: null });
    trials.push({ trial, rpc: { samples: observed.length, newConnections: rpcConnections, viewerP50Ms: quantile(observed,.5), handlerP50Ms: quantile(handler,.5), viewerP95Ms: quantile(observed,.95) }, delivery: Object.fromEntries(Object.entries(deliveries).map(([mode,values])=>[mode,{ samples: values.length, p50Ms: quantile(values,.5), p95Ms: quantile(values,.95), maxMs: Math.max(...values) }])) });
  }
  // Retained pending work: unchanged passes must transfer only page versions.
  await client.append({ scope: "session:pending", kind: "session-status", payload: { conversationId: "pending", sessionKey: { engine: "codex", sessionId: "pending-session" }, hostKind: "codex-app-server", host: "hosted", turn: "idle" } });
  for (let index=0; index<200; index++) await client.command({ operationId: `pending-${index}`, kind: "send", conversationId: "pending", text: "pending message ".repeat(32), policy: "queue", idempotencyKey: `pending-${index}` });
  const stats = async () => client.append({ scope: "system:benchmark", kind: "item", payload: {} }) as Promise<{ effectReads: number; effectBytes: number }>;
  const pages = await effectPages(client);
  const poll = async () => { let after = 0, count = 0; while (true) { const page = await pages.read(["runtime.send"], after); if (!page.length) break; count += page.length; after = Math.max(...page.map(effect=>effect.eventSeq)); } if (count !== 200) throw new Error(`expected 200 retained effects, got ${count}`); };
  const listing = [];
  for (let trial = 0; trial < 3; trial++) {
    await poll();
    const beforePoll = await stats();
    const pollStart = performance.now();
    for (let index=0; index<30; index++) await poll();
    const pollMs = performance.now()-pollStart;
    const afterPoll = await stats();
    listing.push({ trial, retainedPending: 200, passes: 30, rpcCalls: afterPoll.effectReads-beforePoll.effectReads, wireResultBytes: afterPoll.effectBytes-beforePoll.effectBytes, elapsedMs: pollMs });
  }
  const sourceFiles = ["scripts/runtime-delivery-benchmark.ts","src/lib/viewerLoopMonitor.ts", "src/lib/runtime/contracts.ts", "src/lib/runtime/http.ts", "src/lib/runtime/structuredMessageDelivery.ts", "src/lib/runtime/structuredDeliverySignal.ts", "src/lib/runtime/client.ts", "src/lib/runtime/connectionPool.ts", "src/lib/runtime/deliveryEffectPages.ts", "src/lib/runtime/deliveryWake.ts", "src/lib/runtime/structuredDeliveryController.ts", "src/lib/runtime/structuredDeliveryQueue.ts", "src/runtime-host/socket.ts", "src/runtime-host/journal.ts", "src/runtime-host/host.ts"];
  const digest = createHash("sha256");
  for (const file of sourceFiles) { digest.update(file); const location = path.join(import.meta.dir, "..", file); digest.update(fs.existsSync(location) ? fs.readFileSync(location) : "absent"); }
  process.stdout.write(JSON.stringify({ measuredAt: new Date().toISOString(), runtime: Bun.version, sourceSha256: digest.digest("hex"), listing, load: { trials: 3, rpcPerTrial: 100, sendsPerModePerTrial: 20, busySliceMs: 2000, engine: "recording EngineHost", ingress: "real runtime HTTP send handler, registry admission and bound delivery controller", journal: "real SQLite RuntimeJournal", transport: "separate runtime-host process" }, trials },null,2)+"\n");
}
