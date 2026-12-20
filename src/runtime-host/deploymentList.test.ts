import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/runtime/deployments/route";
import type { RuntimeSocketRequest, RuntimeSocketResponse, ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import { VIEWER_DEPLOYMENT_CURSOR_RESTART, viewerDeploymentSummary } from "@/lib/runtime/contracts";
import { newestDeploymentsFirst, compactDeployment } from "@/lib/mcp/compactAnswers";
import { setSelfUpdateServiceForTests } from "@/lib/selfUpdate/instance";
import { ViewerDeploymentCoordinator } from "./deployment";
import { HostCommandViewerDeploymentAdapter } from "./deploymentAdapter";
import { DEPLOYMENT_LIST_STARTED_AT, RuntimeJournal } from "./journal";
import { RuntimeHost } from "./host";
import { serveRuntimeHost } from "./socket";
import { serveViewerDeploymentProxy } from "./deploymentProxy";

function deployment(id: string, createdAt = "2026-09-20T12:00:00.000Z"): ViewerDeploymentStatus {
  return {
    deploymentId: id, idempotencyKey: id, requestedRevision: "a".repeat(40), revision: "a".repeat(40),
    phase: "succeeded", terminal: true, candidate: null, previous: null,
    mcpRuntime: { candidate: null, previous: null, publications: [], health: [] },
    health: [], error: null, owner: { pid: 1, startIdentity: null }, createdAt, updatedAt: createdAt, revisionNumber: 1,
  };
}

function seed(journal: RuntimeJournal, count = 3) {
  const db = (journal as unknown as { db: Database }).db;
  const insert = db.query("INSERT INTO entities(kind,id,revision,state_json,checkpoint_seq,updated_at) VALUES (?, ?, 1, ?, ?, 1)");
  for (let i = 0; i < count; i++) {
    const row = deployment(`deployment-${String(i).padStart(4, "0")}`);
    insert.run("deployment", row.deploymentId, JSON.stringify(row), i + 1);
  }
  insert.run("session", "session-large", JSON.stringify({ conversationId: "session-large", host: "hosted", turn: "running",
    voiceDeliveries: [{ deliveryId: "voice-1", responses: [{ responseId: "response-1", text: "Synthetic runtime transcript. ".repeat(400_000) }] }], recentReceipts: [] }), count + 1);
  return db;
}

test.each(["disabled", "managed"] as const)("HTTP deployment list fetches a bounded wire payload with a %s host", async (mode) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-list-"));
  const socketPath = path.join(directory, "host.sock");
  const journal = new RuntimeJournal(":memory:");
  const db = seed(journal);
  db.exec(`INSERT INTO viewer_deployments(deployment_id, idempotency_key, request_hash, status_json, active, updated_at)
    SELECT id, id, id, state_json, 0, updated_at FROM entities WHERE kind = 'deployment'`);
  const adapter = new HostCommandViewerDeploymentAdapter(async (action) => { throw new Error(`unexpected adapter action: ${action}`); });
  const coordinator = mode === "managed" ? new ViewerDeploymentCoordinator(journal, adapter, { pid: 1, startIdentity: null }) : undefined;
  const host = new RuntimeHost(journal, undefined, coordinator);
  const snapshot = spyOn(journal, "snapshot");
  const snapshotJson = spyOn(journal, "snapshotJson");
  const query = spyOn(db, "query");
  const calls: { request: RuntimeSocketRequest; queries: string[] }[] = [];
  const server = serveRuntimeHost(socketPath, { handle: async (request, options) => {
    const queryStart = query.mock.calls.length;
    const response = await host.handle(request, options);
    calls.push({ request, queries: query.mock.calls.slice(queryStart).map(([sql]) => sql) });
    return response;
  } });
  const writes: ReturnType<typeof spyOn<Socket, "write">>[] = [];
  server.on("connection", (socket) => writes.push(spyOn(socket, "write")));
  const previous = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = socketPath;
  // Force the first GET to resolve install mode through the new host.
  setSelfUpdateServiceForTests(null);
  try {
    const response = await GET(new NextRequest("http://localhost/api/runtime/deployments?limit=1"));
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer.deployments.map((row: ViewerDeploymentStatus) => row.deploymentId)).toEqual(["deployment-0002"]);
    const methods = () => calls.map(({ request }) => request.method);
    const pageMethods = ["viewer-deployment-read", "viewer-deployment-list"] satisfies RuntimeSocketRequest["method"][];
    expect(methods()).toEqual(pageMethods);
    if (mode === "disabled") {
      const next = await GET(new NextRequest(`http://localhost/api/runtime/deployments?limit=1&compact=true&cursor=${answer.nextCursor}`));
      expect(next.status).toBe(200);
      expect((await next.json()).deployments).toEqual([compactDeployment(deployment("deployment-0001"))]);
      const invalid = await GET(new NextRequest("http://localhost/api/runtime/deployments?cursor=invalid"));
      expect(invalid.status).toBe(400);
      // The unsupported mode probes again. The client rejects the invalid cursor before the list RPC.
      expect(methods()).toEqual([...pageMethods, ...pageMethods, "viewer-deployment-read"]);
      // A v1 cursor from the rounded julianday ordering is refused as the
      // caller's to restart, never as an outage worth retrying.
      const v1 = Buffer.from(JSON.stringify([1, Date.parse("2026-09-20T12:00:00.000Z"), "deployment-0002"])).toString("base64url");
      const stale = await GET(new NextRequest(`http://localhost/api/runtime/deployments?limit=1&cursor=${v1}`));
      expect(stale.status).toBe(400);
      expect((await stale.json()).error).toBe(VIEWER_DEPLOYMENT_CURSOR_RESTART);
    }

    const replies = new Map(writes.flatMap((write) => write.mock.calls.map(([frame]) => {
      const response: RuntimeSocketResponse = JSON.parse(frame.toString());
      return [response.id, { response, bytes: Buffer.byteLength(frame) }] as const;
    })));
    const wireBytes = calls.slice(0, pageMethods.length).reduce((total, { request }) => total + replies.get(request.id)!.bytes, 0);
    const probes = calls.filter(({ request }) => request.method === "viewer-deployment-read");
    console.log(JSON.stringify({ profile: "deployment-list-wire", mode, wireBytes, probeWireBytes: probes.map(({ request }) => replies.get(request.id)!.bytes) }));
    expect(wireBytes).toBeLessThan(64 * 1024);
    expect(snapshot).not.toHaveBeenCalled();
    expect(snapshotJson).not.toHaveBeenCalled();
    for (const { request, queries } of probes) {
      const reply = replies.get(request.id)!;
      expect(request.params).toEqual({ deploymentId: "self-update-mode-probe" });
      expect(reply.response.keepAlive).toBe(true);
      expect(reply.bytes).toBeLessThan(1024);
      if (mode === "managed") {
        expect(reply.response).toMatchObject({ ok: true, result: null });
        expect(queries).toEqual(["SELECT status_json FROM viewer_deployments WHERE deployment_id = ?"]);
      } else {
        expect(queries).toEqual([]);
      }
    }
  } finally {
    setSelfUpdateServiceForTests(null);
    if (previous === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const write of writes) write.mockRestore();
    query.mockRestore();
    snapshotJson.mockRestore();
    snapshot.mockRestore();
    journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("indexed pages equal the previous answer, preserve full detail and bypass snapshots", async () => {
  const journal = new RuntimeJournal(":memory:");
  const db = seed(journal, 40);
  try {
    const before = newestDeploymentsFirst(journal.snapshot().deployments);
    const cached = journal.snapshotJson();
    const snapshot = spyOn(journal, "snapshot").mockImplementation(() => { throw new Error("snapshot selected"); });
    const snapshotJson = spyOn(journal, "snapshotJson").mockImplementation(() => { throw new Error("snapshot cache touched"); });
    const changes = db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
    const host = new RuntimeHost(journal);
    const rows: unknown[] = [];
    let cursor: string | null = null;
    do {
      const response = await host.handle({ id: "page", method: "viewer-deployment-list", params: { limit: 7, ...(cursor ? { cursor } : {}) } });
      expect(response.ok).toBe(true);
      const page = response.result as ReturnType<RuntimeJournal["listViewerDeployments"]>;
      expect(page.deployments.length).toBeLessThanOrEqual(7);
      expect(page.hasMore).toBe(page.nextCursor !== null);
      rows.push(...page.deployments);
      cursor = page.nextCursor;
    } while (cursor);
    expect(rows).toEqual(before);
    expect(journal.listViewerDeployments({ limit: 0 }).deployments).toEqual(before.slice(0, 1));
    expect(journal.listViewerDeployments().deployments).toEqual(before.slice(0, 25));
    expect(journal.listViewerDeployments({ limit: 1, compact: true }).deployments).toEqual([compactDeployment(before[0]!)]);
    expect(db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n).toBe(changes);
    expect(snapshot).not.toHaveBeenCalled();
    expect(snapshotJson).not.toHaveBeenCalled();
    snapshot.mockRestore();
    snapshotJson.mockRestore();
    expect(journal.snapshotJson()).toBe(cached);
    for (const params of [{ cursor: "broken" }, { cursor: 1 }, { limit: "10" }, { compact: "yes" }]) {
      expect((await host.handle({ id: "invalid", method: "viewer-deployment-list", params })).ok).toBe(false);
    }
  } finally { journal.close(); }
});

test("SQL selection uses its recency index for both page forms and clamps at 100", () => {
  const journal = new RuntimeJournal(":memory:");
  const db = seed(journal, 240);
  try {
    const queries: string[] = [];
    const query = db.query.bind(db);
    const spy = spyOn(db, "query").mockImplementation(((sql: string) => { queries.push(sql); return query(sql); }) as typeof db.query);
    const first = journal.listViewerDeployments({ limit: 10_000 });
    expect(first.deployments).toHaveLength(100);
    expect(first.hasMore).toBe(true);
    const second = journal.listViewerDeployments({ limit: 2, cursor: first.nextCursor! });
    expect(second.deployments.map(row => row.deploymentId)).toEqual(["deployment-0139", "deployment-0138"]);
    spy.mockRestore();
    for (const sql of queries) {
      const params = sql.includes("< (?, ?)") ? [Date.parse("2026-09-20T12:00:00Z"), Date.parse("2026-09-20T12:00:00Z"), "deployment-0140", 3] : [101];
      const plan = query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      expect(plan.some(row => row.detail.includes("deployment_list_started"))).toBe(true);
      expect(plan.some(row => /TEMP B-TREE/.test(row.detail))).toBe(false);
      if (params.length > 1) expect(plan.some(row => row.detail.includes("SEARCH"))).toBe(true);
      expect(sql).not.toContain("session");
      console.log(JSON.stringify({ profile: "deployment-list-plan", cursor: params.length > 1, plan }));
    }
  } finally { journal.close(); }
});

test("ordering preserves timestamp offsets, millisecond ties and legacy timestamp fallback", () => {
  const journal = new RuntimeJournal(":memory:");
  const db = seed(journal, 4);
  try {
    const times = ["2026-09-20T13:00:00.123+01:00", "2026-09-20T12:00:00.123Z", "invalid", "invalid"];
    for (let i = 0; i < times.length; i++) {
      const row = deployment(`deployment-000${i}`, times[i]);
      if (i === 2) row.updatedAt = "2026-09-21T00:00:00.001Z";
      db.query("UPDATE entities SET state_json = ? WHERE kind = 'deployment' AND id = ?").run(JSON.stringify(row), row.deploymentId);
    }
    const expected = newestDeploymentsFirst(journal.snapshot().deployments);
    const actual: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page = journal.listViewerDeployments({ limit: 1, ...(cursor ? { cursor } : {}) });
      actual.push(...page.deployments);
      cursor = page.nextCursor;
    } while (cursor);
    expect(actual).toEqual(expected);
    expect(expected.map(row => row.deploymentId)).toEqual(["deployment-0002", "deployment-0001", "deployment-0000", "deployment-0003"]);
  } finally { journal.close(); }
});

test("compact wire payload excludes large deployment evidence and matches the existing compact fields", async () => {
  const journal = new RuntimeJournal(":memory:");
  const db = seed(journal, 1);
  try {
    const row = deployment("deployment-0000");
    row.error = "🧪".repeat(200);
    row.health = [{ detail: "Synthetic evidence. ".repeat(100_000) }] as ViewerDeploymentStatus["health"];
    db.query("UPDATE entities SET state_json = ? WHERE kind = 'deployment'").run(JSON.stringify(row));
    const response = await new RuntimeHost(journal).handle({ id: "compact", method: "viewer-deployment-list", params: { compact: true, limit: 1 } });
    expect(response.ok).toBe(true);
    expect((response.result as { deployments: unknown[] }).deployments).toEqual([compactDeployment(row)]);
    expect(viewerDeploymentSummary(row)).toEqual(compactDeployment(row));
    const bytes = Buffer.byteLength(JSON.stringify(response) + "\n");
    expect(bytes).toBeLessThan(1200);
    console.log(JSON.stringify({ profile: "compact-deployment-wire", fullDeploymentBytes: Buffer.byteLength(JSON.stringify(row)), wireBytes: bytes }));
  } finally { journal.close(); }
});

test("index backfills legacy rows and stays correct for old-host writes and mutable phases", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-list-upgrade-"));
  const filename = path.join(directory, "journal.sqlite");
  let journal = new RuntimeJournal(filename);
  const db = seed(journal, 2);
  db.exec("DROP INDEX deployment_list_started");
  journal.close();
  journal = new RuntimeJournal(filename);
  const legacy = new Database(filename);
  try {
    const updated = deployment("deployment-0000", "2026-09-19T12:00:00.123Z");
    updated.updatedAt = "2026-09-21T12:00:00.000Z";
    legacy.query("UPDATE entities SET state_json = ? WHERE kind = 'deployment' AND id = ?").run(JSON.stringify(updated), updated.deploymentId);
    expect(journal.listViewerDeployments({ limit: 1 }).deployments[0]!.deploymentId).toBe("deployment-0001");
    const indexedTime = legacy.query<{ t: number }, []>(`SELECT ${DEPLOYMENT_LIST_STARTED_AT} AS t FROM entities WHERE kind='deployment' AND id='deployment-0000'`).get()!.t;
    expect(indexedTime).toBe(Date.parse(updated.createdAt));
    // Old snapshots remain available to a previous Viewer throughout hand-over.
    expect(journal.snapshot().deployments).toContainEqual(updated);
  } finally { legacy.close(); journal.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("stable Viewer proxy answers while a large deployment index migration runs", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-list-migration-proxy-"));
  const filename = path.join(directory, "journal.sqlite");
  const journal = new RuntimeJournal(filename);
  const db = (journal as unknown as { db: Database }).db;
  seed(journal, 0);
  db.query("INSERT INTO entities(kind,id,revision,state_json,checkpoint_seq,updated_at) VALUES ('deployment',?,1,?,1,1)")
    .run("deployment-z", JSON.stringify(deployment("deployment-z", "2026-10-11T04:58:01.000Z")));
  db.exec("DROP INDEX deployment_list_started");
  db.exec("CREATE INDEX deployment_list_started ON entities(CAST(round(unixepoch(json_extract(state_json, '$.createdAt'), 'subsec') * 1000) AS INTEGER) DESC, id DESC) WHERE kind='deployment'");
  const large = "synthetic journal payload ".repeat(380_000);
  const insert = db.query("INSERT INTO entities(kind,id,revision,state_json,checkpoint_seq,updated_at) VALUES ('session',?,1,?,2,2)");
  for (let index = 0; index < 32; index++) insert.run(`large-${index}`, JSON.stringify({ data: large }));
  expect(fs.statSync(filename).size).toBeGreaterThan(250 * 1024 * 1024);
  journal.close();

  const upstream = http.createServer((_request, response) => { response.writeHead(200); response.end("viewer-ready"); });
  upstream.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => upstream.once("listening", resolve));
  const upstreamAddress = upstream.address();
  if (!upstreamAddress || typeof upstreamAddress === "string") throw new Error("fixture Viewer did not bind a TCP port");
  const targetFile = path.join(directory, "viewer-release.json");
  fs.writeFileSync(targetFile, JSON.stringify({ endpoint: `http://127.0.0.1:${upstreamAddress.port}`, image: "fixture", container: "fixture", revision: "fixture" }));
  const proxy = serveViewerDeploymentProxy(targetFile, 0);
  await new Promise<void>(resolve => proxy.once("listening", resolve));
  const proxyAddress = proxy.address();
  if (!proxyAddress || typeof proxyAddress === "string") throw new Error("stable proxy did not bind a TCP port");
  let migrationSettled = false;
  const opening = RuntimeJournal.open(filename).then(opened => { migrationSettled = true; return opened; });
  try {
    const response = await fetch(`http://127.0.0.1:${proxyAddress.port}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("viewer-ready");
    expect(migrationSettled).toBe(false);
    const migrated = await opening;
    expect(migrated.listViewerDeployments({ limit: 1 }).deployments[0]?.deploymentId).toBe("deployment-z");
    migrated.close();
  } finally {
    if (!migrationSettled) await opening.then(journal => journal.close(), () => undefined);
    proxy.close();
    upstream.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

test("the off-thread index migration runs from a single-file bundle like the packaged runtime host", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-list-migration-bundle-"));
  try {
    const filename = path.join(directory, "journal.sqlite");
    const journal = new RuntimeJournal(filename);
    const db = (journal as unknown as { db: Database }).db;
    db.exec("DROP INDEX deployment_list_started");
    db.exec("CREATE INDEX deployment_list_started ON entities(CAST(round((julianday(json_extract(state_json, '$.createdAt')) - 2440587.5) * 86400000) AS INTEGER) DESC, id DESC) WHERE kind='deployment'");
    const insert = db.query("INSERT INTO entities(kind,id,revision,state_json,checkpoint_seq,updated_at) VALUES ('deployment',?,1,?,1,1)");
    insert.run("deployment-z", JSON.stringify(deployment("deployment-z", "2026-10-11T04:58:01.000Z")));
    insert.run("deployment-a", JSON.stringify(deployment("deployment-a", "2026-10-11T04:58:01.001Z")));
    journal.close();

    // Bundle the way scripts/prepack.mjs bundles the host: one output file.
    const entry = path.join(directory, "entry.ts");
    fs.writeFileSync(entry, `
      import { RuntimeJournal } from ${JSON.stringify(path.join(import.meta.dir, "journal.ts"))};
      const journal = await RuntimeJournal.open(process.argv[2]);
      console.log(JSON.stringify(journal.listViewerDeployments({ limit: 2 }).deployments.map(row => row.deploymentId)));
      journal.close();
    `);
    const built = await Bun.build({ entrypoints: [entry], target: "bun", format: "esm", outdir: path.join(directory, "dist"), naming: "runtime-host.mjs" });
    expect(built.success, built.logs.join("\n")).toBe(true);
    expect(fs.readdirSync(path.join(directory, "dist"))).toEqual(["runtime-host.mjs"]);
    const child = Bun.spawnSync([process.execPath, path.join(directory, "dist", "runtime-host.mjs"), filename], {
      cwd: directory, env: { ...process.env, LLV_STATE_DIR: directory }, stdout: "pipe", stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString().trim())).toEqual(["deployment-a", "deployment-z"]);
    expect(fs.existsSync(`${filename}.before-deployment-list-millis.sqlite`)).toBe(true);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 60_000);

test("the started-at expression equals the subsec form it replaced, without needing SQLite 3.42", () => {
  // The previous expression, kept here as the reference. Bun's own SQLite runs both.
  const subsec = "COALESCE(CAST(round(unixepoch(json_extract(state_json, '$.createdAt'), 'subsec') * 1000) AS INTEGER), CAST(round(unixepoch(json_extract(state_json, '$.updatedAt'), 'subsec') * 1000) AS INTEGER), -8640000000000000)";
  expect(DEPLOYMENT_LIST_STARTED_AT).not.toContain("subsec");
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE entities(state_json TEXT)");
    const stamps = ["2026-09-20T12:00:00.000Z", "2026-09-19T12:00:00.123Z", "2026-09-19T12:00:00.999Z", "2026-09-19T12:00:00Z",
      "2026-09-19 12:00:00.5", "2026-09-19T15:00:00.001+03:00", "1970-01-01T00:00:00.000Z", "1969-12-31T23:59:59.999Z",
      "2099-12-31T23:59:59.987Z", "2026-02-29T00:00:00Z", "not a date", ""];
    const insert = db.query("INSERT INTO entities VALUES (?)");
    for (const createdAt of stamps) insert.run(JSON.stringify({ createdAt, updatedAt: "2026-10-01T00:00:00.250Z" }));
    insert.run(JSON.stringify({ updatedAt: "2026-10-01T00:00:00.250Z" }));
    insert.run(JSON.stringify({}));
    const rows = db.query<{ next: number; previous: number }, []>(`SELECT ${DEPLOYMENT_LIST_STARTED_AT} AS next, ${subsec} AS previous FROM entities`).all();
    expect(rows).toHaveLength(stamps.length + 2);
    for (const row of rows) expect(row.next).toBe(row.previous);
    expect(rows[1]!.next).toBe(Date.parse("2026-09-19T12:00:00.123Z"));
    expect(rows.at(-1)!.next).toBe(-8640000000000000);
  } finally { db.close(); }
});
