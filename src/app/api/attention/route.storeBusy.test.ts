import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { NextRequest } from "next/server";

import { answerAttentionRequest, attentionRecordsForSurface, raiseAttentionRequest } from "@/lib/attention/service";
import { AttentionStoreError, readAttentionFile } from "@/lib/attention/store";
import { ACCEPTED_LANDING_GRACE_MS, OFFER_TTL_MS } from "@/lib/attention/types";
import { resetLegacyDocumentStoresForTests, setLegacyDocumentWriteHookForTests } from "@/lib/state/legacyDocumentStore";
import { POST as answer } from "./[id]/route";
import { GET, POST } from "./route";

const previousStateDir = process.env.LLV_STATE_DIR;
const start = Date.parse("2026-07-01T10:00:00Z");
const url = "http://127.0.0.1/api/attention";
const input = {
  origin: "root-agent", intent: "show", target: { kind: "pipeline", pipelineId: "lane" },
  frameAtCreation: { project: "demo", rect: { x: 0, y: 0, w: 600, h: 780 }, boardRevision: 4 },
  reason: "Review the lane.",
} as const;
let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "attention-route-"));
  process.env.LLV_STATE_DIR = sandbox;
  setSystemTime(start);
  raiseAttentionRequest(input, { id: "request" });
  for (const deviceId of ["first", "second"]) {
    expect(answerAttentionRequest("request", { kind: "offer", deviceId }).ok).toBe(true);
  }
  // Finish first-use imports before the competing writer takes the database.
  attentionRecordsForSurface();
});

afterEach(() => {
  setSystemTime();
  setLegacyDocumentWriteHookForTests(null);
  resetLegacyDocumentStoresForTests();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// The synchronous Viewer writer uses a zero busy timeout. Hold the lock
// across every response, including a refused write, until stdin closes.
async function withWriter(check: () => Promise<void>) {
  const writer = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1], { readwrite: true });
    db.exec("BEGIN IMMEDIATE");
    console.log("locked");
    await Bun.stdin.text();
    db.exec("ROLLBACK");
    db.close();
  `, path.join(sandbox, "state.sqlite")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    expect(new TextDecoder().decode((await writer.stdout.getReader().read()).value).trim()).toBe("locked");
    await check();
    expect(writer.exitCode).toBeNull();
  } finally {
    writer.stdin.end();
    expect(await writer.exited).toBe(0);
  }
}

async function read(query = "deviceId=first") {
  const response = await GET(new NextRequest(url + "?" + query));
  return { ...await response.json(), status: response.status };
}

test("a poll with no expiry never attempts a write", async () => {
  const writes: string[] = [];
  setLegacyDocumentWriteHookForTests(collection => { writes.push(collection); });
  expect((await read()).status).toBe(200);
  expect((await read("records=only")).status).toBe(200);
  expect(writes).toEqual([]);
});

test("both board reads succeed while the writer refuses creation and answers", async () => {
  await withWriter(async () => {
    const post = (suffix: string, body: unknown) => new NextRequest(url + suffix, {
      method: "POST", headers: { host: "127.0.0.1", origin: new URL(url).origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    for (const response of [
      await POST(post("", input)),
      await answer(post("/request", { kind: "decline", deviceId: "first" }), { params: Promise.resolve({ id: "request" }) }),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("1");
      expect(await response.json()).toMatchObject({ error: "ATTENTION_STATE_BUSY" });
    }
    expect(await read("records=only")).toMatchObject({ status: 200, notices: [{ id: "request" }] });
    expect(await read()).toMatchObject({
      status: 200, expired: [], offer: { status: "actionable", request: { id: "request" } },
      live: [{ request: { id: "request" } }],
    });
  });
});

test("a busy expiry stays hidden until a poll can commit and report it once per device", async () => {
  setSystemTime(start + OFFER_TTL_MS);
  await withWriter(async () => {
    for (const device of ["first", "second", "first"]) {
      expect(await read("deviceId=" + device)).toMatchObject({ status: 200, live: [], offer: null, expired: [] });
    }
    expect(await read("records=only")).toMatchObject({ status: 200, notices: [] });
    expect(readAttentionFile().requests[0]!.state).toBe("offered");
  });
  for (const device of ["second", "first"]) {
    expect(await read("deviceId=" + device)).toMatchObject({ status: 200, live: [], offer: null, expired: ["request"] });
    resetLegacyDocumentStoresForTests();
    expect(readAttentionFile().requests[0]).toMatchObject({ state: "expired", expiredCause: "ttl" });
    expect((await read("deviceId=" + device)).expired).toEqual([]);
  }
});

test("a later write settles a lost landing and leaves both reports for polling", async () => {
  expect(answerAttentionRequest("request", { kind: "accept", deviceId: "first" }).ok).toBe(true);
  setSystemTime(start + ACCEPTED_LANDING_GRACE_MS);
  await withWriter(async () => {
    expect(await read()).toMatchObject({ status: 200, live: [], offer: null, expired: [] });
    expect(await read("records=only")).toMatchObject({ status: 200, notices: [] });
  });
  raiseAttentionRequest(input, { id: "replacement" });
  resetLegacyDocumentStoresForTests();
  expect(readAttentionFile().requests[0]).toMatchObject({ state: "expired", expiredCause: "lost" });
  expect(await read()).toMatchObject({ status: 200, expired: ["request"], live: [{ request: { id: "replacement" } }] });
  await withWriter(async () => {
    expect(await read("deviceId=second")).toMatchObject({ status: 200, expired: [] });
  });
  expect((await read("deviceId=second")).expired).toEqual(["request"]);
  expect((await read()).expired).toEqual([]);
  expect((await read("deviceId=second")).expired).toEqual([]);
});

test("a broken expiry write remains an error and leaves the report pending", async () => {
  setSystemTime(start + OFFER_TTL_MS);
  setLegacyDocumentWriteHookForTests(collection => {
    if (collection === "attention") throw new AttentionStoreError("write failed");
  });
  expect(await read()).toMatchObject({ status: 503, error: "ATTENTION_STATE_UNAVAILABLE" });
  setLegacyDocumentWriteHookForTests(null);
  expect((await read()).expired).toEqual(["request"]);
});

test("neither board read hides a corrupt stored request", async () => {
  resetLegacyDocumentStoresForTests();
  const db = new Database(path.join(sandbox, "state.sqlite"), { readwrite: true });
  try {
    expect(db.run("UPDATE state_rows SET value_json = ? WHERE collection = 'attention' AND row_key = 'r:request'",
      [JSON.stringify({ key: "r:request", value: {} })]).changes).toBe(1);
    db.run("UPDATE state_collections SET revision = revision + 1 WHERE collection = 'attention'");
  } finally {
    db.close();
  }
  for (const query of ["deviceId=first", "records=only"]) {
    expect(await read(query)).toMatchObject({ status: 503, error: "ATTENTION_STATE_UNAVAILABLE" });
  }
});
