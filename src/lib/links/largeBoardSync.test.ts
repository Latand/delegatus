/**
 * Board sync between two isolated installs with a work-sized board: about
 * 1 300 tasks with long two-byte text and details, 75 open lanes and live
 * agent rows, on an install whose task store another writer holds again and
 * again (docs/design/linked-installs.md M.13). Both installs are their own
 * process on port 0, started and stopped by this file.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, expect, test } from "bun:test";
import { createLinkTestInstalls, type Captured } from "./testInstalls";

const fixtures = createLinkTestInstalls();
const { root, key, install, request, link, tasksOf, captured, patchOn, seedTranscript } = fixtures;
afterEach(fixtures.stopAll);
afterAll(fixtures.cleanup);

type Row = { id: string; exported: boolean; open: boolean };
const workBoard = async (base: string, count: number): Promise<Row[]> =>
  (await request(base, "/test/work-board", "POST", { project: key, count })).body.rows as Row[];
const holdWriter = async (base: string, ms: number) => expect((await request(base, `/test/hold-writer?ms=${ms}`)).status).toBe(200);
const peerRow = async (base: string) => ((await request(base, "/api/links/peers")).body.peers as { state: string; error: string | null; detail?: string }[])[0]!;
const grantRow = async (base: string) => ((await request(base, "/api/links/grants")).body.grants as { error: string | null; detail?: string | null }[])[0]!;

const STAGES = ["plan", "build", "review", "fix", "publish"];
/** Open lanes, each on its own open task, with attempts and findings. */
const openLanes = (rows: Row[], count: number) => rows.filter((row) => row.open).slice(0, count).map((row, n) => ({
  project: key, id: (n + 1).toString(16).padStart(8, "0"), taskIds: [row.id], state: n % 7 === 0 ? "needs_decision" : "running", current: "build",
  stages: STAGES.map((id, index) => ({ id, role: "builder", engine: "codex", model: "gpt-6.1-sol",
    ...(id === "review" ? { onFail: { to: "fix", maxRounds: 2 } } : {}),
    ...(index < 3 ? { attempt: { state: index === 1 ? "running" : "passed", findings: Array.from({ length: 12 }, (_v, f) => `finding ${f} ${"x".repeat(240)}`) } } : {}) })),
}));

/** Every sync body of both directions keeps to the page limits. */
function expectBoundedPages(calls: Captured[]): void {
  for (const call of calls) {
    expect(Buffer.byteLength(call.request)).toBeLessThanOrEqual(1_048_576);
    expect(Buffer.byteLength(call.response)).toBeLessThanOrEqual(1_048_576);
    for (const rows of [JSON.parse(call.request).push?.rows, call.response ? JSON.parse(call.response).tasks?.rows : undefined]) {
      if (!rows) continue;
      expect(rows.length).toBeLessThanOrEqual(200);
      if (rows.length > 1) expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThanOrEqual(512 * 1024 + rows.length + 1);
    }
  }
}

test("a work-sized board on a busy store reaches the other install whole, each task once, in bounded pages", async () => {
  const a = await install("large-A");
  const b = await install("large-B");
  const peerId = await link(a, b, { projects: [key] }, b, false);
  const there = await workBoard(b, 1_300);
  const here = await workBoard(a, 120);
  expect((await request(b, "/test/pipeline", "POST", { many: openLanes(there, 75) })).status).toBe(200);
  for (let n = 0; n < 40; n++) seedTranscript("large-B", `Fixture agent prompt ${n}`, undefined, `session-${n}`);
  expect((await request(b, "/test/scan")).status).toBe(200);

  // A writer holds B's task store as the first page of the exchange arrives.
  await holdWriter(b, 2_500);
  const first = await request(a, `/api/links/peers/${peerId}`, "POST");
  expect([first.status, first.body.error ?? null]).toEqual([200, null]);

  // Lanes keep writing while the next syncs run.
  let writing = true, writes = 0;
  const open = there.filter((row) => row.open);
  const writer = (async () => {
    while (writing) {
      expect((await patchOn(b, open[writes % open.length]!.id, { text: `Fixture edited while syncing ${writes}` })).status).toBe(200);
      writes++;
    }
  })();
  for (let round = 0; round < 4; round++) {
    await request(a, "/test/store?reset=1");
    const answer = await request(a, `/api/links/peers/${peerId}`, "POST");
    expect([round, answer.status, answer.body.error ?? null, answer.body.detail ?? null]).toEqual([round, 200, null, null]);
  }
  writing = false;
  await writer;
  expect(writes).toBeGreaterThan(0);
  for (let round = 0; round < 2; round++) expect((await request(a, `/api/links/peers/${peerId}`, "POST")).status).toBe(200);
  expectBoundedPages(await captured(b));

  const onA = await tasksOf(a), onB = await tasksOf(b);
  const ids = onA.map((task) => task.id);
  expect(new Set(ids).size).toBe(ids.length);
  const expected = [...there.filter((row) => row.exported), ...here.filter((row) => row.exported)].map((row) => row.id);
  const held = new Set(ids);
  expect(expected.filter((id) => !held.has(id))).toEqual([]);
  // Closed tasks past the export window stay on their owner.
  expect(there.filter((row) => !row.exported && held.has(row.id))).toEqual([]);
  const held_B = new Set(onB.map((task) => task.id));
  expect(here.filter((row) => row.exported && !held_B.has(row.id))).toEqual([]);
  // The edits made during the exchange arrived with their own words.
  const textOnB = new Map(onB.map((task) => [task.id, task.text]));
  for (const task of onA) if (textOnB.has(task.id)) expect(task.text).toBe(textOnB.get(task.id)!);
  const lanes = (await request(a, "/api/links/agents")).body.lanes as unknown[];
  expect(lanes).toHaveLength(75);
  expect(await peerRow(a)).toMatchObject({ state: "active", error: null });
}, 240_000);

test("a refused page keeps the body every release sends and names the failed check beside it, on both sides", async () => {
  const a = await install("limit-A");
  const b = await install("limit-B");
  const peerId = await link(a, b, { projects: [key] }, b, false);
  const peer = JSON.parse(fs.readFileSync(path.join(root, "limit-A", "links/peers.json"), "utf8")).peers[0] as { token: string; grantId: string };
  const refused = async (body: string) => {
    const answer = await fetch(`${b}/api/peer/v1/boards/sync`, { method: "POST", body,
      headers: { "content-type": "application/json", "x-delegatus-peer": `${peer.grantId}.${peer.token}` } });
    return [answer.status, await answer.json(), answer.headers.get("x-delegatus-limit"), (await grantRow(b)).detail];
  };
  // One refusal of the body itself and one of what it holds.
  expect(await refused(" ".repeat(1_048_577))).toEqual([400, { error: "malformed" }, "request-bytes", "request-bytes"]);
  expect(await refused("{}")).toEqual([400, { error: "malformed" }, "version", "version"]);
  // An answer over the cap is refused by the caller, which names it too.
  await request(b, "/test/pad-answer?to=1048577");
  const answer = await request(a, `/api/links/peers/${peerId}`, "POST");
  expect([answer.status, answer.body.error, answer.body.detail]).toEqual([409, "malformed", "reply-bytes"]);
  expect(await peerRow(a)).toMatchObject({ state: "failing", error: "malformed", detail: "reply-bytes" });
}, 60_000);

test("a store that stays busy past the wait is reported as busy on both sides, and the next sync recovers", async () => {
  const a = await install("busy-A");
  const b = await install("busy-B");
  const peerId = await link(a, b, { projects: [key] }, b, false);
  await workBoard(a, 20);
  await request(b, "/test/link-wait?ms=50");
  // Held far past the exchange and released by hand, however slow the machine.
  await holdWriter(b, 60_000);
  const refused = await request(a, `/api/links/peers/${peerId}`, "POST");
  expect([refused.status, refused.body.error]).toEqual([409, "busy"]);
  expect(await peerRow(a)).toMatchObject({ state: "failing", error: "busy" });
  expect(await grantRow(b)).toMatchObject({ error: "busy" });
  await request(b, "/test/link-wait");
  await request(b, "/test/release-writer");
  const recovered = await request(a, `/api/links/peers/${peerId}`, "POST");
  expect([recovered.status, recovered.body.error ?? null]).toEqual([200, null]);
  const peer = await peerRow(a);
  expect([peer.state, peer.error, peer.detail ?? null]).toEqual(["active", null, null]);
  expect((await tasksOf(b)).length).toBeGreaterThan(0);
}, 90_000);
