import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-transcript-route-"));
const savedState = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = root;

const { fixture, attempt, lane, submitted, step } = await import("@/lib/pipelines/engine.cloud.fixture");
const { createCloudTranscriptReader } = await import("@/lib/pipelines/cloudTranscript");
const { createCloudTranscriptStore } = await import("@/lib/pipelines/cloudTranscriptStore");
const { HostedRateLimit } = await import("@/lib/pipelines/cloudHostedErrors");
const { loadPipelines, savePipelines } = await import("@/lib/pipelines/store");
type CloudStageClient = import("@/lib/pipelines/cloudStage").CloudStageClient;
/* The engine fixture moves the state directory to its own; that is where a write would land. */
const state = process.env.LLV_STATE_DIR!;

/* The route is mounted over the real store and the real reader; only the provider transport and the account choice are fakes. */
let transport: NonNullable<CloudStageClient["readTranscript"]>;
let asked: string[] = [];
const original = await import("@/lib/pipelines/cloudTranscript");
/** Who the attempt's steps are read under; the account may be signed in as somebody else since. */
const WHO = "a".repeat(64);
let present = WHO;
const reader = () => createCloudTranscriptReader({
  // Its own memory every time, as another Viewer process has.
  store: createCloudTranscriptStore({ owns: () => true }),
  client: () => ({ signedIn: async () => ({ state: "somebody", who: present }), readTranscript: (input: Parameters<typeof transport>[0]) => { asked.push(input.before ?? "newest"); return transport(input); } }) as unknown as CloudStageClient,
  account: () => ({ engine: "codex", accountId: "cloud-account", kind: "managed", home: path.join(root, "account"), transcriptRoot: root, env: { NODE_ENV: "test" } }),
});
let readCloudTranscript = reader();
mock.module("@/lib/pipelines/cloudTranscript", () => ({ ...original, readCloudTranscript: (...args: Parameters<typeof readCloudTranscript>) => readCloudTranscript(...args) }));
const route = await import("./route");

const get = (query: string, id = lane().id) => route.GET(new NextRequest(`http://localhost/api/pipelines/${id}/transcript?${query}`), { params: Promise.resolve({ id }) });
beforeEach(() => { savePipelines([]); present = WHO; readCloudTranscript = reader(); asked = []; transport = async () => ({ entries: [{ id: "i1", at: null, payload: { type: "agentMessage", id: "i1", text: "Reading the diff." } }], before: "older", scrub: value => value }); });
afterEach(() => { savePipelines([]); });
process.on("exit", () => { fs.rmSync(root, { recursive: true, force: true }); if (savedState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = savedState; });

async function running() {
  const f = await fixture();
  f.client.submit = async () => ({ taskId: "current-review-1", taskUrl: "https://example.com/cloud/current-review-1", thread: { threadId: "current-review-1", turnId: "turn-1" } });
  f.client.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
  await submitted(f.h);
  return f;
}

test("the route answers one page of a running stage and serves no other method", async () => {
  await running();
  const response = await get("stageId=review&attempt=1&limit=20");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = await response.json();
  expect(body).toMatchObject({ live: true, steps: [{ id: "i1", kind: "step" }] });
  // The provider's own word for the position stays here and comes back whole.
  expect(typeof body.before).toBe("string");
  expect(body.before).not.toContain("older");
  expect((await get(`stageId=review&attempt=1&before=${encodeURIComponent(body.before)}`)).status).toBe(200);
  expect(asked).toEqual(["newest", "older"]);
  const lost = await get("stageId=review&attempt=1&before=older");
  expect([lost.status, (await lost.json()).code]).toEqual([410, "position_lost"]);
  expect(Object.keys(route).filter(name => /^(?:HEAD|POST|PUT|PATCH|DELETE)$/.test(name))).toEqual([]);
});

test.each(["codex-cloud", "claude-cloud"] as const)("%s provider metadata never returns credentials", async from => {
  await running();
  if (from === "claude-cloud") { const record = lane(), [run] = record.runs; Object.assign(run!.attempts.at(-1)!.definition!, { runtime: from }); savePipelines([record]); }
  const login = { token: ["login", "value", "fixture"].join("-"), organization: "organization-fixture-0001", account: "account-fixture-0002" }, values = Object.values(login);
  const cursor = from === "codex-cloud" ? JSON.stringify(["turn-1", JSON.stringify(login)]) : `${values.join(".")}.${Buffer.from(JSON.stringify(login)).toString("base64")}`;
  transport = async input => ({ entries: [{ id: "1", at: values.join(" "), endedAt: login.token, payload: from === "codex-cloud" ? { type: "agentMessage", id: "i1", text: "A step." } : { type: "assistant", message: { content: [{ type: "text", text: "A step." }] } } }],
    before: input.before === null ? cursor : null, scrub: value => value });
  const first = await (await get("stageId=review&attempt=1")).text(), before = (JSON.parse(first) as { before: string }).before;
  const next = `stageId=review&attempt=1&before=${encodeURIComponent(before)}`, second = await get(next);
  expect([second.status, asked]).toEqual([200, ["newest", cursor]]);
  const seen = [first, next, await second.text()].join("\n");
  for (const value of values) for (const form of [value, encodeURIComponent(value), Buffer.from(value).toString("base64").slice(0, 16), Buffer.from(JSON.stringify(login)).toString("base64").slice(0, 24)]) expect(seen).not.toContain(form);
  expect(first).toContain("A step.");
});

/* Everything this process could have stored: each file by its bytes, each
 * database by its rows, so neither a page rewrite nor a checkpoint reads as a
 * change and a new row in an old file does. */
function stored(): Record<string, string> {
  const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  const found: Record<string, string> = {};
  for (const file of [root, state].flatMap(base => (fs.readdirSync(base, { recursive: true }) as string[]).map(name => path.join(base, name))).sort()) {
    const name = path.relative(state, file);
    if (!fs.statSync(file).isFile() || /-(?:wal|shm)$/.test(name)) continue;
    if (!name.endsWith(".sqlite")) { found[name] = digest(fs.readFileSync(file)); continue; }
    const db = new Database(file, { readonly: true });
    try {
      for (const { name: table } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()) {
        found[`${name}#${table}`] = digest(db.query(`SELECT * FROM "${table}"`).all().map(row => JSON.stringify(row, (_key, value) => typeof value === "bigint" ? String(value) : value)).sort().join("\n"));
      }
    } finally { db.close(); }
  }
  return found;
}
const WORD = "lighthouse", AT = Date.UTC(2026, 9, 22, 12);
/** What a person would see change: hits for a word of the cloud conversation, and Activity's totals. */
async function visible() {
  const { searchTranscripts } = await import("@/lib/search/transcriptSearch");
  const { activityTokensResponse } = await import("@/lib/activity/tokenReport");
  const result = searchTranscripts({ query: WORD, limit: 10 } as never);
  const activity = await activityTokensResponse(new URLSearchParams({ from: "2026-10-22", to: "2026-10-22", tz: "UTC" }), { canChoose: true, memberId: null } as never, { now: () => AT + 3_600_000 });
  return { hits: result.total, indexed: result.stats, tokens: activity.totals };
}
async function indexed(name: string, body: string) {
  const { indexTranscriptSources } = await import("@/lib/search/transcriptSearch");
  await indexTranscriptSources([{ path: name, project: "repo-fixture", engine: "codex", size: body.length, mtimeMs: AT }], { readMessages: async function* () { yield { body, speaker: "assistant", timestamp: AT / 1000, byteOffset: 0, lineNumber: 1 }; } });
}
async function counted(id: string, output: number) {
  const { ActivityStore } = await import("@/lib/activity/store");
  const { commitUsage, maintainUsage } = await import("@/lib/activity/tokenStore");
  const store = ActivityStore.open();
  try {
    const db = store.db;
    maintainUsage(db, AT, "UTC");
    commitUsage(db, { owner: { conversation: "fixture", project: "repo-fixture", engine: "claude", role: "reviewer", pipeline: null, stage: null }, malformed: 0, now: AT,
      records: [{ engine: "claude", id, at: AT, model: "claude-opus-5-5", tier: null, counts: { requests: 1, input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output, reasoning: 0 } }],
      attribution: () => ({ account: "account-a", member: "", model: null, tier: null }) } as never);
  } finally { store.close(); }
}

/** The kept steps have a folder of their own; whatever else changed is named. */
const FOLDER = "cloud-conversations/";
const elsewhere = (all: Record<string, string>) => Object.fromEntries(Object.entries(all).filter(([name]) => !name.startsWith(FOLDER)));

test("first open, refresh and paging write the attempt's own file, and leave the record, search and Activity unchanged", async () => {
  await running();
  const steps = { entries: [{ id: "i1", at: "2026-10-22T12:00:00Z", payload: { type: "agentMessage", id: "i1", text: `The ${WORD} step.` } }], before: "older", scrub: (value: string) => value, who: WHO };
  await indexed("local.jsonl", "An unrelated local answer."); await counted("local", 40);
  transport = async () => steps;
  const before = stored(), shown = await visible();
  expect(shown).toMatchObject({ hits: 0, tokens: { output: 40 } });
  const first = await get("stageId=review&attempt=1");
  expect(first.status).toBe(200);
  const body = await first.json();
  expect(JSON.stringify(body.steps)).toContain(WORD);
  for (const query of ["&limit=20", `&before=${encodeURIComponent(body.before)}`]) expect((await get(`stageId=review&attempt=1${query}`)).status).toBe(200);
  expect(elsewhere(stored())).toEqual(before);
  expect(Object.keys(stored()).filter(name => name.startsWith(FOLDER))).toHaveLength(1);
  expect(await visible()).toEqual(shown);
  // Kept steps are read back from there and nowhere else, and that changes nothing either.
  const kept = stored();
  readCloudTranscript = reader();
  expect((await (await get("stageId=review&attempt=1&first=1")).json()).stored).toBeDefined();
  expect(stored()).toEqual(kept);
  expect(await visible()).toEqual(shown);

  // The same comparison sees each kind of write a first read could make.
  for (const [name, write] of [
    ["a transcript file", async () => { fs.writeFileSync(path.join(state, "cloud-session.jsonl"), WORD); }],
    ["a line in a file that was there", async () => { fs.appendFileSync(path.join(state, "cloud-session.jsonl"), WORD); }],
    ["a search row", async () => { await indexed("cloud.jsonl", `The ${WORD} step.`); }],
    ["Activity tokens", async () => { await counted("cloud", 7); }],
  ] as const) {
    const kept = elsewhere(stored()), was = await visible();
    readCloudTranscript = reader();
    let written = false;
    transport = async () => { if (!written) { written = true; await write(); } return steps; };
    expect((await get("stageId=review&attempt=1")).status).toBe(200);
    expect(JSON.stringify(elsewhere(stored())) === JSON.stringify(kept), name).toBe(false);
    const now = await visible();
    if (name === "a search row") expect(now.hits).toBe(was.hits + 1);
    if (name === "Activity tokens") expect(now.tokens.output).toBe(was.tokens.output + 7);
  }
});

test("reading a stage changes no lane", async () => {
  await running();
  const lanes = JSON.stringify(loadPipelines());
  for (const query of ["", "&limit=20"]) expect((await get(`stageId=review&attempt=1${query}`)).status).toBe(200);
  expect(JSON.stringify(loadPipelines())).toBe(lanes);
});

test("kept steps open without the provider, and never to somebody else's sign-in or an unknown attempt", async () => {
  await running();
  const page = { entries: [{ id: "i1", at: null, payload: { type: "agentMessage", id: "i1", text: "A kept step." } }], before: null, scrub: (value: string) => value, who: WHO };
  transport = async () => page;
  await get("stageId=review&attempt=1");
  transport = async () => { throw new Error("no connection"); };
  readCloudTranscript = reader(); asked = [];
  const opened = await (await get("stageId=review&attempt=1&first=1")).json();
  expect([opened.steps.length, opened.live, typeof opened.stored.at]).toEqual([1, true, "number"]);
  present = "b".repeat(64);
  const refused = await get("stageId=review&attempt=1&first=1");
  expect([refused.status, await refused.json()]).toEqual([409, { error: "The account that ran this stage is signed in as somebody else now", code: "login_changed" }]);
  expect((await get("stageId=review&attempt=2&first=1")).status).toBe(404);
  expect(asked).toEqual([]);
});

test("the transcript follows local member access before contacting the provider", async () => {
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
  const { createWorkspace, placeProject } = await import("@/lib/team/workspaces");
  const { workspaceRoute } = await import("@/lib/team/workspaceRoute");
  await running();
  const record = lane();
  // A team changes who may read; it lives in a state directory of its own.
  const team = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-transcript-team-"));
  process.env.LLV_STATE_DIR = team;
  resetTeamStoreForTests();
  try {
    const store = teamStore(), now = Date.now(), cookies = new Map<string, string>(), stamp = new Date(now).toISOString();
    const [owner, member] = (["owner", "member"] as const).map(role => {
      const row = { id: `m_${role}`, name: role, role, status: "active" as const, color: "teal" as const, telegram: null, createdAt: stamp, createdBy: "claim" as const, revokedAt: null };
      store.insertMember(row); cookies.set(role, mintSession(store, row.id, "claim", { surface: "desktop", browser: "chrome" }, now).value);
      return row;
    });
    const [mine, other] = ["a", "b"].map(letter => `w_${letter.repeat(32)}`);
    createWorkspace(store, owner!, { id: mine!, name: "Alpha", projects: ["repo-alpha"] });
    createWorkspace(store, owner!, { id: other!, name: "Beta", projects: ["repo-beta"] });
    store.putWorkspaceMember(mine!, member!.id, "member", owner!.id, stamp);
    // Placed in the member's own workspace, and still no member's transcript to read.
    placeProject(store, owner!, "legatus:fixture", mine!);
    const as = (who: string | null) => ({ headers: { host: "localhost", ...(who ? { cookie: `${MEMBER_COOKIE}=${cookies.get(who)}` } : {}) } });
    const local = workspaceRoute("/api/session", (() => Response.json("local transcript")) as (request: Request) => Response);
    for (const [project, permitted] of [["repo-alpha", true], ["repo-beta", false], ["legatus:fixture", false]] as const) {
      savePipelines([{ ...record, project }]);
      // Steps of it are kept already: the owner has read it.
      transport = async () => ({ entries: [{ id: "i1", at: null, payload: { type: "agentMessage", id: "i1", text: "A kept step." } }], before: null, scrub: value => value, who: WHO });
      const read = (who: string | null) => route.GET(new NextRequest(`http://localhost/api/pipelines/${record.id}/transcript?stageId=review&attempt=1`, as(who)), { params: Promise.resolve({ id: record.id }) });
      asked = []; readCloudTranscript = reader();
      const answer = await read("member");
      expect([project, answer.status, asked.length]).toEqual([project, permitted ? 200 : 403, permitted ? 1 : 0]);
      if (!permitted) expect(await answer.json()).toMatchObject({ code: "workspace_forbidden" });
      const keptSteps = await route.GET(new NextRequest(`http://localhost/api/pipelines/${record.id}/transcript?stageId=review&attempt=1&first=1`, as("member")), { params: Promise.resolve({ id: record.id }) });
      expect([keptSteps.status, "steps" in await keptSteps.json()]).toEqual([permitted ? 200 : 403, permitted]);
      expect(asked).toHaveLength(permitted ? 1 : 0);
      // The decision is the one a local transcript of the same project gets.
      const { agentRegistry, AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
      const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
      setAgentRegistryForTests(new AgentRegistry(path.join(team, `${project.replace(":", "-")}.json`)));
      const file = path.join(team, "local.jsonl");
      agentRegistry().reconcileConversations([{ engine: "claude", path: file, accountId: null, launchProfile: emptyLaunchProfile({ cwd: team, project }), turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: stamp }]);
      expect((await local(new NextRequest(`http://localhost/api/session?${new URLSearchParams({ path: file })}`, as("member")))).status).toBe(answer.status);
      setAgentRegistryForTests(null);
      expect((await read(null)).status).toBe(401);
      expect(asked).toHaveLength(permitted ? 1 : 0);
      expect((await read("owner")).status).toBe(200);
    }
  } finally {
    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = state;
    fs.rmSync(team, { recursive: true, force: true });
  }
});

test.each(["", "stageId=review", "stageId=review&attempt=0", "stageId=review&attempt=1&limit=101", "stageId=review&attempt=1&limit=0", "stageId=review&attempt=1&before=", `stageId=review&attempt=1&before=${"x".repeat(8193)}`])("a malformed read is refused before the lane is looked up: %s", async query => {
  let asked = false;
  transport = async () => { asked = true; throw new Error("not reached"); };
  const response = await get(query, "missing");
  expect(response.status).toBe(400);
  expect((await response.json()).code).toBe("invalid_request");
  expect(asked).toBe(false);
});

test("an unknown lane answers 404", async () => {
  const response = await get("stageId=review&attempt=1", "missing");
  expect([response.status, (await response.json()).code]).toEqual([404, "not_found"]);
});

test("a 429 in the window leaves the lane's stored record as it was, failure count included, and the engine keeps polling", async () => {
  const f = await running();
  const before = JSON.stringify(loadPipelines());
  transport = async () => { throw new HostedRateLimit("Codex Cloud handshake refused", "account-limit", 9_000); };
  for (let index = 0; index < 5; index++) {
    const response = await get("stageId=review&attempt=1");
    expect(response.status).toBe(429);
    expect((await response.json()).retryAfterMs).toBeGreaterThan(0);
  }
  expect(JSON.stringify(loadPipelines())).toBe(before);
  expect(attempt().cloud?.failures ?? 0).toBe(0);
  f.h.advanceWallClock(60_000);
  await step(f.h);
  expect(attempt().cloud).toMatchObject({ phase: "polling", observed: { state: "pending" } });
  expect(attempt().cloud?.failures ?? 0).toBe(0);
});
