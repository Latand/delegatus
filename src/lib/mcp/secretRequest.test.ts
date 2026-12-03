import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";
import { checkEnvironment } from "../../../scripts/gate-cache";
import { createGateSandbox, isolatedEnvironment } from "../../../scripts/local-gate";

/*
 * docs/design/secure-secret-input.md §13 tests 5, 6, 7 and 10 for slice 3,
 * end to end: MCP SDK clients over stdio (the real entry point) and over HTTP
 * (the real /api/mcp handler) reach the real tool service, its bindings and
 * receipts, and the real Viewer routes. The operator's entry goes through the
 * real owner route. Only the conversation send is a recording port.
 */

const original = { ...process.env };
const root = createGateSandbox();
Object.assign(process.env, isolatedEnvironment(root, checkEnvironment(process.env)));
const projectDir = path.join(root, "project");
fs.mkdirSync(projectDir);
process.env.LLV_SECRET_ROOTS = projectDir;
delete process.env.LLV_STAGING;

const { POST: createRoute } = await import("@/app/api/secret-requests/route");
const { POST: readRoute } = await import("@/app/api/secret-requests/read/route");
const { POST: valueRoute } = await import("@/app/api/secret-requests/[id]/value/route");
const { POST: declineRoute } = await import("@/app/api/secret-requests/[id]/decline/route");
const { handleMcpHttpRequest, setMcpHttpDependenciesForTests } = await import("./http");
const { createMcpToolService, SqliteMcpReceiptStore, MUTATING_MCP_TOOL_NAMES, OPTIONAL_READ_KEY_TOOLS } = await import("./server");
const { viewerMcpBindings, viewerMcpToolPolicy, productionViewerControlDependencies } = await import("./bindings");
const { agentRegistry, closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { spawnCapabilityDigest } = await import("@/lib/agent/callerClaims");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
const { OPERATOR_COOKIE, soloBrowserSession } = await import("@/lib/agent/operatorSession");
const { findSecretRequestRecord, secretRequestRecords } = await import("@/lib/secretRequests/store");
const { secretCallerWorld } = await import("@/lib/secretRequests/caller");
const outcomes = await import("@/lib/secretRequests/outcome");
const { SECRET_BODY_TYPE, SECRET_REVISION_HEADER } = await import("@/lib/secretRequests/view");

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const PROJECT = "secret-request-project";
const SEAT = "conversation_secret_seat";
const WORKER = "conversation_secret_worker";
const MANUAL = "conversation_secret_manual";
const ORIGIN = "http://127.0.0.1:8898";
let now = NOW;
const clock = spyOn(Date, "now").mockImplementation(() => now);

/* Every byte an agent-facing path produced, for the canary search. */
const answers: string[] = [];
const consoleLines: unknown[][] = [];
const sent: { conversationId: string; clientMessageId: string; text: string }[] = [];
const refuseSendsTo = new Set<string>();
let stdioErr = "";

const registry = agentRegistry();
function launch(conversationId: `conversation_${string}`, launcher?: `conversation_${string}`) {
  const started = registry.beginSpawnRequest({
    engine: "codex", cwd: projectDir, transport: "structured", conversationId, role: "builder", clientAttemptId: conversationId,
    launchProfile: emptyLaunchProfile({ cwd: projectDir, project: PROJECT, title: `${conversationId.slice(20)} title`, role: "worker" }),
    ...(launcher ? { launcher: { conversationId: launcher, notify: false } } : {}),
  });
  if (started.kind !== "created") throw new Error("fixture spawn not created");
  registry.settleSpawn(started.receipt.launchId, {
    key: { engine: "codex", sessionId: conversationId }, artifactPath: path.join(root, `${conversationId}.jsonl`),
    cwd: projectDir, accountId: "default", status: "unhosted", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  });
  return registry.rotateSpawnCapabilityForReceipt(started.receipt.launchId);
}
const seatCapability = launch(SEAT);
const workerCapability = launch(WORKER, SEAT);
const manualCapability = launch(MANUAL);
beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Own the fixture project", clientRequestId: "secret-seat", mode: "existing", conversationId: SEAT });
completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "secret-seat", conversationId: SEAT, path: null });

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(raw) {
  const request = new NextRequest(raw);
  const { pathname } = request.nextUrl;
  if (pathname === "/api/mcp") return handleMcpHttpRequest(request);
  if (pathname === "/api/secret-requests" && request.method === "POST") return createRoute(request);
  if (pathname === "/api/secret-requests/read" && request.method === "POST") return readRoute(request);
  return new Response(null, { status: 404 });
} });
process.env.LLV_VIEWER_CONTROL_URL = server.url.origin;
const receipts = new SqliteMcpReceiptStore(path.join(process.env.LLV_STATE_DIR!, "http-mcp-receipts.sqlite"));
const service = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies()), receipts, viewerMcpToolPolicy());
setMcpHttpDependenciesForTests({
  service: async () => service,
  conversationForCapability: capability => registry.conversationIdForSpawnCapabilityDigest(spawnCapabilityDigest(capability)),
});

const ports: import("@/lib/secretRequests/outcome").SecretOutcomePorts = {
  now: () => Date.now(),
  world: secretCallerWorld,
  async send(message) {
    if (refuseSendsTo.has(message.conversationId)) return { state: "refused" };
    sent.push(message);
    return { state: "sent", operationId: `op-${sent.length}` };
  },
  async recover({ conversationId, clientMessageId }) {
    const found = sent.findIndex(item => item.conversationId === conversationId && item.clientMessageId === clientMessageId);
    return found < 0 ? { state: "absent" } : { state: "sent", operationId: `op-${found + 1}` };
  },
};
outcomes.startSecretRequestSweep(ports);

async function httpClient(capability: string) {
  const client = new Client({ name: "secret-request-fixture", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", server.url), {
    requestInit: { headers: { "x-llv-spawn-capability": capability } },
  }));
  return client;
}
async function stdioClient(capability: string) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(import.meta.dir, "entry.ts")], stderr: "pipe",
    env: {
      PATH: process.env.PATH!, NODE_ENV: "test", HOME: process.env.HOME!, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME!,
      TMPDIR: process.env.TMPDIR!, LLV_STATE_DIR: process.env.LLV_STATE_DIR!, LLV_VIEWER_CONTROL_URL: server.url.origin,
      LLV_SPAWN_CAPABILITY: capability, LLV_GATE_RUNNER: "off",
    },
  });
  transport.stderr?.on("data", (chunk: Buffer) => { stdioErr += chunk.toString(); });
  const client = new Client({ name: "secret-request-seat", version: "1" });
  await client.connect(transport);
  return client;
}
const seat = await stdioClient(seatCapability);
const worker = await httpClient(workerCapability);
const manual = await httpClient(manualCapability);
type Answer = { ok: boolean; requestId: string; requests: { requestId: string }[]; [field: string]: unknown };
let sequence = 0;
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: name === "request_secret" ? { clientRequestId: `secret-${++sequence}`, ...args } : args });
  answers.push(JSON.stringify(result));
  return result.structuredContent as Answer;
}
function enter(id: string, value: Uint8Array<ArrayBuffer>) {
  const record = findSecretRequestRecord(id)!;
  return valueRoute(new NextRequest(`${ORIGIN}/api/secret-requests/${id}/value`, {
    method: "POST", body: value,
    headers: { host: "127.0.0.1:8898", origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}`,
      "content-type": SECRET_BODY_TYPE, [SECRET_REVISION_HEADER]: record.destinationRevision },
  }), { params: Promise.resolve({ id }) });
}
function decline(id: string) {
  return declineRoute(new NextRequest(`${ORIGIN}/api/secret-requests/${id}/decline`, {
    method: "POST", headers: { host: "127.0.0.1:8898", origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}` },
  }), { params: Promise.resolve({ id }) });
}
const settle = (id: string) => outcomes.deliverSecretOutcome(id);

afterAll(async () => {
  await outcomes.stopSecretRequestSweep();
  for (const client of [seat, worker, manual]) await client.close();
  server.stop(true);
  receipts.close();
  setMcpHttpDependenciesForTests(null);
  closeAgentRegistryForTests();
  clock.mockRestore();
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  fs.rmSync(root, { recursive: true, force: true });
});

test("both tools are listed with their schemas and classified as a recoverable mutation and an optional-key read", async () => {
  for (const client of [seat, worker]) {
    const tools = (await client.listTools()).tools;
    const request = tools.find(tool => tool.name === "request_secret")!;
    const read = tools.find(tool => tool.name === "read_secret_request")!;
    expect(request.inputSchema.required).toContain("clientRequestId");
    expect(Object.keys(request.inputSchema.properties!)).toEqual(expect.arrayContaining(["purpose", "destination", "format", "minLength", "expiresInMinutes", "taskId", "cancelRequestId"]));
    expect(JSON.stringify(request.inputSchema)).not.toMatch(/"(value|secret|password)"\s*:/);
    expect(read.inputSchema.required ?? []).not.toContain("clientRequestId");
  }
  expect(MUTATING_MCP_TOOL_NAMES.has("request_secret")).toBe(true);
  expect(OPTIONAL_READ_KEY_TOOLS.has("read_secret_request")).toBe(true);
  /* A call without purpose and destination, or a cancel with other fields, is refused at the protocol boundary. */
  const refused = await seat.callTool({ name: "request_secret", arguments: { clientRequestId: "incomplete", purpose: "Only a purpose" } });
  expect(refused.isError).toBe(true);
  expect(await secretRequestRecords()).toEqual([]);
});

test("the seat (stdio) and an agent it launched (HTTP) may ask; an agent the operator started by hand may not", async () => {
  const fromSeat = await call(seat, "request_secret", { purpose: "Deploy token for the fixture service",
    destination: { kind: "env", path: path.join(projectDir, ".env"), key: "SERVICE_TOKEN" } });
  expect(fromSeat).toMatchObject({ ok: true, state: "pending", reference: `#secret-${fromSeat.requestId.slice(3, 11)}`,
    destination: { kind: "env", path: path.join(projectDir, ".env"), key: "SERVICE_TOKEN", effect: "env-add", git: "outside-repository" },
    expiresAt: new Date(NOW + 1440 * 60_000).toISOString() });
  expect(typeof fromSeat.next).toBe("string");
  expect(findSecretRequestRecord(fromSeat.requestId)?.requester).toMatchObject({ conversationId: SEAT, role: "orchestrator" });

  const fromWorker = await call(worker, "request_secret", { clientRequestId: "worker-file", purpose: "Database password",
    destination: { kind: "file", path: path.join(projectDir, "db-password") } });
  expect(fromWorker).toMatchObject({ ok: true, state: "pending", destination: { kind: "file", effect: "file-create" } });
  expect(findSecretRequestRecord(fromWorker.requestId)?.requester).toMatchObject({
    conversationId: WORKER, role: "builder", seat: { conversationId: SEAT },
  });
  /* A replay under the same key answers the same request; one record exists. */
  const replay = await call(worker, "request_secret", { clientRequestId: "worker-file", purpose: "Database password",
    destination: { kind: "file", path: path.join(projectDir, "db-password") } });
  expect(replay).toMatchObject({ ok: true, requestId: fromWorker.requestId, replayed: true });
  const changed = await call(worker, "request_secret", { clientRequestId: "worker-file", purpose: "Another purpose",
    destination: { kind: "file", path: path.join(projectDir, "db-password") } });
  expect(changed.ok).toBe(false);

  const refused = await call(manual, "request_secret", { purpose: "Hand-started ask", destination: { kind: "file", path: path.join(projectDir, "manual") } });
  expect(refused).toMatchObject({ ok: false, code: "secret_caller_not_allowed", retryable: false });
  expect(String(refused.error)).not.toContain(projectDir);
  expect((await secretRequestRecords()).map(row => row.requester.conversationId).sort()).toEqual([SEAT, WORKER]);
});

test("the caller can submit the example from an outside-roots refusal", async () => {
  const extra = path.join(root, "extra");
  fs.mkdirSync(extra);
  const previous = process.env.LLV_SECRET_ROOTS!;
  process.env.LLV_SECRET_ROOTS = [projectDir, extra].join(":");
  try {
    for (const [client, kind] of [[seat, "file"], [worker, "env"]] as const) {
      const occupied = path.join(projectDir, ".env.local");
      if (kind === "env") fs.writeFileSync(occupied, "");
      const request = { purpose: "Service credential", destination: { kind, ...(kind === "env" && { key: "SERVICE_KEY" }) } };
      const outside = path.join(root, "outside");
      const refused = await call(client, "request_secret", { ...request, destination: { ...request.destination, path: outside } });
      expect(refused).toMatchObject({ ok: false, code: "secret_destination_outside_roots" });
      const message = String(refused.error);
      for (const allowed of [projectDir, extra]) expect(message).toContain(JSON.stringify(allowed));
      expect(message).not.toContain(outside);
      const example = /Use destination\.path ("(?:[^"\\]|\\.)*")/.exec(message);
      expect(example).not.toBeNull();
      const filename = JSON.parse(example![1]) as string;
      if (kind === "env") expect(filename).not.toBe(occupied);
      const created = await call(client, "request_secret", { ...request, destination: { ...request.destination, path: filename } });
      const resolved = path.join(fs.realpathSync(path.dirname(filename)), path.basename(filename));
      expect(created).toMatchObject({ ok: true, state: "pending", destination: { kind, path: resolved } });
      expect((await call(client, "request_secret", { cancelRequestId: created.requestId })).ok).toBe(true);
    }
  } finally {
    process.env.LLV_SECRET_ROOTS = previous;
  }
});

test("a random canary entered by the operator reaches only the destination file; agents learn saved, where and length", async () => {
  const canary = `cnry${randomBytes(18).toString("hex")}`;
  const logs = (["info", "log", "warn", "error", "debug", "trace"] as const).map(method => spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleLines.push(args); }));
  const filename = path.join(projectDir, "api-key");
  try {
    const created = await call(worker, "request_secret", { purpose: "API key for the canary", destination: { kind: "file", path: filename } });
    const response = await enter(created.requestId, new TextEncoder().encode(canary));
    expect(response.status).toBe(200);
    answers.push(await response.text());
    await settle(created.requestId);

    const read = await call(worker, "read_secret_request", { requestId: created.requestId });
    expect(read).toMatchObject({ ok: true, state: "entered", length: canary.length, destination: { path: filename, effect: "file-create" }, outcomeMessage: "sent" });
    const seatRead = await call(seat, "read_secret_request", { requestId: created.requestId });
    expect(seatRead).toMatchObject({ ok: true, state: "entered", requester: { conversationId: WORKER } });
    const list = await call(worker, "read_secret_request", {});
    expect(list.requests.map((row: { requestId: string }) => row.requestId)).toContain(created.requestId);

    const message = sent.find(item => item.clientMessageId === `secret-request:${created.requestId}:entered`)!;
    expect(message.conversationId).toBe(WORKER);
    expect(message.text).toContain(filename);
    expect(message.text).toContain(`${canary.length} characters`);
    /* A second delivery pass sends nothing more. */
    await settle(created.requestId);
    expect(sent.filter(item => item.clientMessageId === message.clientMessageId)).toHaveLength(1);

    expect(fs.readFileSync(filename, "utf8")).toBe(`${canary}\n`);
    expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
    const agentFacing = [...answers, JSON.stringify(sent), JSON.stringify(await secretRequestRecords()), JSON.stringify(consoleLines), stdioErr];
    for (const text of agentFacing) expect(text.includes(canary)).toBe(false);
    /* Every file under the sandbox, the receipt stores of both transports and
       the state store included, holds no canary except the destination. */
    let scanned = 0;
    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (!entry.isFile() || file === filename) continue;
      scanned++;
      expect(fs.readFileSync(file).includes(canary), file).toBe(false);
    }
    expect(scanned).toBeGreaterThan(3);
  } finally {
    for (const log of logs) log.mockRestore();
  }
});

test("the caller rule fences reads and withdrawals; a withdrawal sends no message", async () => {
  const fromSeat = (await secretRequestRecords()).find(row => row.requester.conversationId === SEAT && row.state === "pending")!;
  const hidden = await call(worker, "read_secret_request", { requestId: fromSeat.id });
  expect(hidden).toMatchObject({ ok: false, code: "secret_request_not_found" });
  const foreignCancel = await call(worker, "request_secret", { cancelRequestId: fromSeat.id });
  expect(foreignCancel).toMatchObject({ ok: false, code: "secret_request_not_found" });
  expect(findSecretRequestRecord(fromSeat.id)?.state).toBe("pending");
  expect((await call(manual, "read_secret_request", {})).requests).toEqual([]);

  const withdrawn = await call(seat, "request_secret", { cancelRequestId: fromSeat.id });
  expect(withdrawn).toMatchObject({ ok: true, state: "cancelled", endedBy: "requester" });
  expect(findSecretRequestRecord(fromSeat.id)?.transitions.at(-1)).toMatchObject({ state: "cancelled", actor: "requester" });
  await settle(fromSeat.id);
  expect(sent.some(item => item.clientMessageId.startsWith(`secret-request:${fromSeat.id}:`))).toBe(false);
  expect((await enter(fromSeat.id, new Uint8Array([65]))).status).toBe(409);
  expect(fs.existsSync(path.join(projectDir, ".env"))).toBe(false);
});

test("a decline reaches the seat when the asker can no longer take messages", async () => {
  const created = await call(worker, "request_secret", { purpose: "Declined ask", destination: { kind: "file", path: path.join(projectDir, "declined") } });
  refuseSendsTo.add(WORKER);
  try {
    expect((await decline(created.requestId)).status).toBe(200);
    await settle(created.requestId);
  } finally { refuseSendsTo.delete(WORKER); }
  const message = sent.find(item => item.clientMessageId === `secret-request:${created.requestId}:cancelled`)!;
  expect(message.conversationId).toBe(SEAT);
  expect(message.text).toContain("declined by the operator; nothing was written");
  expect(findSecretRequestRecord(created.requestId)?.outcome).toMatchObject({ state: "sent", conversationId: SEAT, attempts: 2 });
  expect(fs.existsSync(path.join(projectDir, "declined"))).toBe(false);
});

test("expiry is recorded by a read and by the hourly sweep, each with one message and nothing written", async () => {
  const readExpired = await call(worker, "request_secret", { purpose: "Expires on read", expiresInMinutes: 5,
    destination: { kind: "file", path: path.join(projectDir, "read-expired") } });
  const sweptExpired = await call(seat, "request_secret", { purpose: "Expires in the sweep", expiresInMinutes: 5,
    destination: { kind: "file", path: path.join(projectDir, "swept-expired") } });
  now = NOW + 6 * 60_000;
  const read = await call(worker, "read_secret_request", { requestId: readExpired.requestId });
  expect(read).toMatchObject({ ok: true, state: "expired", endedBy: "expiry" });
  await settle(readExpired.requestId);
  const swept = await outcomes.sweepSecretRequests(ports);
  expect(swept.expired).toEqual([sweptExpired.requestId]);
  expect(findSecretRequestRecord(sweptExpired.requestId)?.transitions.at(-1)).toMatchObject({ state: "expired", actor: "expiry" });
  for (const [id, to] of [[readExpired.requestId, WORKER], [sweptExpired.requestId, SEAT]] as const) {
    const messages = sent.filter(item => item.clientMessageId === `secret-request:${id}:expired`);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ conversationId: to });
    expect(messages[0]!.text).toContain("expired at 2026-11-26T12:05:00.000Z without an answer; nothing was written");
  }
  expect((await enter(sweptExpired.requestId, new Uint8Array([65]))).status).toBe(409);
  expect(fs.existsSync(path.join(projectDir, "read-expired")) || fs.existsSync(path.join(projectDir, "swept-expired"))).toBe(false);
  /* A second sweep finds nothing owed and sends nothing again. */
  const before = sent.length;
  expect(await outcomes.sweepSecretRequests(ports)).toEqual({ expired: [], delivered: [] });
  expect(sent).toHaveLength(before);
});
