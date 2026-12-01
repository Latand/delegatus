/** Isolated transport/delivery benchmark; run through gate-slot.sh. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { DeliveryProgressStore } from "../src/lib/runtime/deliveryProgress";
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
  const [{ AgentRegistry }, { bindStructuredDeliveryQueue }, { captureProcessIdentity },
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
  const destination = path.join(root, "destination.ndjson");
  const calls = new Map<string, number>();
  const admitted = new Map<string, number>();
  const landed = new Map<string, string>();
  const arrivals = new Map<string, number>();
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
  let maxAgeMs = 0;
  let oldestId: string | null = null;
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
        if (entry.id === "slow-recipient") await Bun.sleep(250);
        const seen = host.ledger.receipts.has(entry.id);
        const receipt = await send(entry);
        if (!seen) {
          fs.appendFileSync(destination, JSON.stringify([entry.id, conversationId]) + "\n");
          landed.set(entry.id, conversationId);
          arrivals.set(entry.id, performance.now());
          const age = performance.now() - (admitted.get(entry.id) ?? performance.now());
          if (age > maxAgeMs) { maxAgeMs = age; oldestId = entry.id; }
        }
        if (entry.id === "lost-native" && !seen) throw new Error("fixture lost native acknowledgement");
        return receipt;
      } }) });
  }
  const filename = path.join(root, "registry.json");
  fs.writeFileSync(filename, JSON.stringify({ version: 2, entries, conversations, receipts: {} }));
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename: path.join(root, "registry.sqlite") });
  let counts = measurementCounters();
  const measure = (key: keyof typeof counts) => { counts[key]++; };
  const stats = () => client.append({ scope: "system:benchmark", kind: "item", payload: {} }) as Promise<{ effectReads: number }>;
  const bind = () => bindStructuredDeliveryQueue(hosts, { registry, client, measure, progress, recover: async () => null });
  const admit = (operationId: string, conversationId: string) => {
    if (!admitted.has(operationId)) admitted.set(operationId, performance.now());
    return handleRuntimeCommand(new NextRequest("http://localhost/api/runtime/send", { method: "POST",
      headers: { host: "localhost", "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ operationId, conversationId, text: "Benchmark message", policy: "queue", idempotencyKey: operationId }) }),
      "send", { enabled: () => true, structuredEnabled: () => true, registry: () => registry, client: () => client,
        enqueue: (request, dependencies) => enqueueStructuredMessage(request, { ...dependencies, recover: async () => null }), kick: kickStructuredDeliveryQueue });
  };
  const waitForDestination = async (id: string, recipient: string) => {
    const deadline = performance.now() + 30_000;
    while (!landed.has(id) && performance.now() < deadline) await Bun.sleep(10);
    if (landed.get(id) !== recipient) throw new Error(`destination missing for ${id}`);
  };
  try {
    await bind();
    const before = await stats();
    counts = measurementCounters();
    const emptyStart = performance.now();
    await Bun.sleep(60_000);
    const empty = { ...counts, elapsedMs: performance.now() - emptyStart, effectRpc: (await stats()).effectReads - before.effectReads };
    counts = measurementCounters();
    const sparseStart = performance.now();
    const admissionStats = await stats();
    for (let i = 0; i < 64; i++) {
      const operationId = `sparse-${i}`;
      const conversationId = recipients[i % fleet]!;
      const response = await admit(operationId, conversationId);
      if (!response.ok) throw new Error(`admission ${operationId} returned ${response.status}`);
      await waitForDestination(operationId, conversationId);
    }
    const writes: [string, string][] = fs.readFileSync(destination, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const distinct = new Set(writes.map(([id]) => id));
    const resends = [...calls.values()].reduce((sum, count) => sum + count - 1, 0);
    if (distinct.size !== 64 || writes.length !== 64 || resends || writes.some(([id, recipient]) =>
      !admitted.has(id) || recipient !== recipients[Number(id.slice(7)) % fleet])) throw new Error("destination or replay count mismatch");
    const sparse = { ...counts, elapsedMs: performance.now() - sparseStart, effectRpc: (await stats()).effectReads - admissionStats.effectReads,
      destinations: distinct.size, resends, duplicateAppends: writes.length - distinct.size, maxUndeliveredAgeMs: maxAgeMs,
      oldestId, outstanding: admitted.size - distinct.size, hostVisitsPerDelivery: (counts.nativeHostVisits + counts.guardHostVisits) / distinct.size,
      wakesPerDelivery: counts.wakeCallbacks / distinct.size };
    if (!sparse.recipientWakes || !sparse.keyedHostReads || !sparse.journalLists || !sparse.wakeCallbacks) {
      throw new Error("delivery measurements missing");
    }
    const scenarios = [];
    for (const scenario of ["same-recipient", "slow-recipient", "handover", "writer-refusal", "lost-acceptance", "lost-native", "double-wake"]) {
      const pairs: [string, string][] = [[scenario, recipients[scenario === "lost-native" ? 2 : 0]!]];
      if (scenario === "same-recipient") pairs.push(["second-action", recipients[0]!]);
      if (scenario === "slow-recipient") pairs.push(["fast-recipient", recipients[1]!]);
      counts = measurementCounters();
      const start = performance.now();
      const before = await stats();
      const lock = scenario === "writer-refusal" ? new Database(progressFile) : null;
      let refused = false;
      try {
        lock?.exec("BEGIN IMMEDIATE");
        const submitting = Promise.all(pairs.map(([id, recipient]) => admit(id, recipient)));
        if (scenario === "double-wake") await Promise.all([kickStructuredDeliveryQueue(true, recipients[0]), kickStructuredDeliveryQueue(true, recipients[0])]);
        await submitting;
        if (lock) {
          progress.note(scenario, recipients[0]!, { waitReason: "dispatching" });
          refused = !progress.flush();
        }
      } finally { if (lock) { lock.exec("ROLLBACK"); lock.close(); } }
      if (scenario === "writer-refusal" && (!refused || !progress.flush())) throw new Error("progress refusal or recovery missing");
      if (scenario === "handover") await bind();
      if (scenario === "lost-acceptance" || scenario === "handover") await admit(scenario, recipients[0]!);
      await Promise.all(pairs.map(([id, recipient]) => waitForDestination(id, recipient)));
      if (scenario === "lost-native") await Bun.sleep(10_000);
      const resends = pairs.reduce((total, [id]) => total + (calls.get(id) ?? 0) - 1, 0);
      if (resends !== 0 || scenario === "lost-acceptance" && !lostAcceptance) throw new Error(`delivery evidence mismatch in ${scenario}`);
      scenarios.push({ scenario, ...counts, effectRpc: (await stats()).effectReads - before.effectReads,
        resends, progressRefused: refused, elapsedMs: performance.now() - start,
        destinations: pairs.map(([id]) => ({ id, ageMs: arrivals.get(id)! - admitted.get(id)!,
          nativeWrites: calls.get(id), recipient: landed.get(id), outstanding: false })) });
    }
    const retirementRoot = path.join(root, "retirement");
    fs.mkdirSync(retirementRoot);
    const { report } = await readChildJson<{ report: StructuredHostRetirementReport }>(
      [path.join(import.meta.dir, "../src/lib/runtime/structuredHostRetirement.paging.fixture.ts"), "paging"], retirementRoot);
    const refusals: Record<string, number> = {};
    for (const refusal of report.refused) refusals[refusal.clause] = (refusals[refusal.clause] ?? 0) + 1;
    return { fleet, empty, sparse, scenarios, fixtureHash: createHash("sha256").update(JSON.stringify([engines, recipients, [...admitted.keys()]])).digest("hex"),
      retirement: { examined: report.evaluated, refusals, unknown: report.refused.filter(row => row.undetermined).length,
        changed: report.refused.filter(row => row.changed).length, confirmedStops: report.retired.length,
        naturalExits: report.gone?.length ?? 0, pendingCleanup: report.failed.length } };
  } finally { await bindStructuredDeliveryQueue([], { registry, client: null }); progress.close(); registry.close(); }
}

if (process.argv.includes("--actuate")) {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const repetitions = [];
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
