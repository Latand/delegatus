import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tokens-route-"));
const previous = new Map<string, string | undefined>();
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR", "LLV_CODEX_HOME"]) {
  previous.set(key, process.env[key]); process.env[key] = path.join(sandbox, key); fs.mkdirSync(process.env[key]!, { recursive: true });
}
const { NextRequest } = await import("next/server");
const { GET } = await import("./route");
const { GET: timeGET } = await import("../route");
const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
const { mintSession } = await import("@/lib/team/sessions");
const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
const { ActivityStore, LOCAL_HOST_KEY } = await import("@/lib/activity/store");
const { commitUsage, DAY } = await import("@/lib/activity/tokenStore");
afterAll(() => { resetTeamStoreForTests(); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key]=value; } fs.rmSync(sandbox, { recursive: true, force: true }); });
function get(query: string, headers: Record<string,string>={}) { return GET(new NextRequest(`http://127.0.0.1/api/activity/tokens?${query}`, { headers: { host: "127.0.0.1", ...headers } })); }
test("the real route rejects cross-origin calls and serves an uncached empty bootstrap", async () => {
  expect((await get("", { origin: "https://evil.example", "sec-fetch-site":"cross-site" })).status).toBe(403);
  const response = await get(""); expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json(); expect(body.params.preset).toBe("7d"); expect(body.coverage.countedFrom).toBeNull();
  expect(JSON.stringify(body)).not.toContain(sandbox);
});
test("the route enforces owner authority on every member/account selector, including after a cached owner read", async () => {
  const team=teamStore(), now=Date.now();
  for (const [id, role] of [["m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","owner"],["m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","member"]] as const) team.insertMember({ id, role, name: role, status:"active", color:"teal", telegram:null, createdAt:new Date(now).toISOString(), createdBy:"claim", revokedAt:null });
  const owner=mintSession(team,"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","claim",{surface:"desktop",browser:"chrome"},now);
  const member=mintSession(team,"m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","claim",{surface:"desktop",browser:"chrome"},now);
  for (const query of ["member=all","member=m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","stack=member","list=member","stack=account","list=account","account=fixture"]) {
    expect((await get(query,{cookie:`llv_member=${owner.value}`})).status).toBe(200);
    const refused=await get(query,{cookie:`llv_member=${member.value}`}); expect(refused.status).toBe(403); expect((await refused.json()).code).toBe("activity_member_forbidden");
  }
  expect((await get("",{cookie:`llv_member=${member.value}`})).status).toBe(200);
});
test("the existing Time route accepts and clamps the same free range to 366 days", async () => {
  const team=teamStore(), now=Date.now(), ownerId="m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  if (!team.member(ownerId)) team.insertMember({ id:ownerId, role:"owner", name:"owner", status:"active", color:"teal", telegram:null, createdAt:new Date(now).toISOString(), createdBy:"claim", revokedAt:null });
  const owner=mintSession(team,ownerId,"claim",{surface:"desktop",browser:"chrome"},now);
  const response=await timeGET(new NextRequest("http://127.0.0.1/api/activity?from=2020-01-01&to=2026-10-17&tz=UTC", {headers:{host:"127.0.0.1",cookie:`llv_member=${owner.value}`}}));
  expect(response.status).toBe(200); const body=await response.json(); expect(body.days).toHaveLength(366);
  expect(body.days.at(-1).date).toBe("2026-10-17");
});
test("an unreadable store returns a generic uncached failure without a private path", async () => {
  const state=process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR=path.join(sandbox,"corrupt-state");
  fs.mkdirSync(path.join(process.env.LLV_STATE_DIR,"activity"),{recursive:true});
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR,"activity","records.sqlite"),"invalid fixture database");
  try {
    const response=await get(""); expect(response.status).toBe(500); expect(response.headers.get("cache-control")).toBe("no-store");
    const body=await response.text(); expect(body).toContain("activity token report unavailable"); expect(body).not.toContain(sandbox);
  } finally {process.env.LLV_STATE_DIR=state;}
});

const OWNER = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", MEMBER = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
/** A case's own state directory and default Codex home, its two members, and no reading held from another case. */
async function isolated(run: (world: { dir: string; home: string; now: number; owner: Record<string, string>; member: Record<string, string> }) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(sandbox, "case-")), held = new Map<string, string | undefined>(), now = Date.now();
  const shared = globalThis as { __delegatusCodexAccountUsage?: unknown };
  for (const key of ["LLV_STATE_DIR", "LLV_CODEX_HOME"]) { held.set(key, process.env[key]); process.env[key] = path.join(dir, key); fs.mkdirSync(process.env[key]!); }
  held.set("LLV_CODEX_BINARY", process.env.LLV_CODEX_BINARY);
  resetTeamStoreForTests(); delete shared.__delegatusCodexAccountUsage;
  try {
    const team = teamStore();
    for (const [id, role] of [[OWNER, "owner"], [MEMBER, "member"]] as const) team.insertMember({ id, role, name: role, status: "active", color: "teal", telegram: null, createdAt: new Date(now).toISOString(), createdBy: "claim", revokedAt: null });
    const cookie = (id: string) => ({ cookie: `llv_member=${mintSession(team, id, "claim", { surface: "desktop", browser: "chrome" }, now).value}` });
    await run({ dir, home: process.env.LLV_CODEX_HOME!, now, owner: cookie(OWNER), member: cookie(MEMBER) });
  } finally {
    for (const [key, value] of held) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    resetTeamStoreForTests(); delete shared.__delegatusCodexAccountUsage;
  }
}
/** A stand-in `codex` executable: it answers the handshake and the usage read, and writes down every method it is sent.
    A home holding `day` answers for that date instead. */
function fakeCodex(dir: string, day: string, log: string): string {
  const file = path.join(dir, "codex");
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
let startDate = ${JSON.stringify(day)};
try { startDate = fs.readFileSync(process.env.CODEX_HOME + "/day", "utf8"); } catch {}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, message.method + "\\n");
  if (message.id === undefined) return;
  const result = message.method === "account/usage/read" ? { summary: {}, dailyUsageBuckets: [{ startDate, tokens: 7000000 }] } : {};
  process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
}).on("close", () => process.exit(0));
`, { mode: 0o755 });
  return file;
}
/** A million local tokens of the default account on `day`, and counting that began well before it. */
function seedCounted(day: string, now: number) {
  const store = ActivityStore.open();
  try {
    const counts = { input: 100_000, cacheRead: 700_000, cacheWrite: 0, cacheWrite1h: 0, output: 200_000, reasoning: 0, requests: 1 };
    for (const [thread, at] of [["early", now - 10 * DAY], ["counted", Date.parse(`${day}T12:00:00Z`)]] as const) {
      store.transaction(() => commitUsage(store.db, { owner: { conversation: thread, project: "repo-fixture", engine: "codex", role: "builder", pipelineId: null, stageId: null },
        records: [{ engine: "codex", id: thread, at, model: "gpt-6.1-sol", tier: "default", counts, cumulative: { total: 1_000_000, input: 800_000, cached: 700_000, cacheWrite: 0, output: 200_000, reasoning: 0 } }],
        attribution: () => ({ member: "operator", account: "codex:default", model: null, tier: null }), malformed: 0, now }));
    }
    store.setHostState(LOCAL_HOST_KEY, { coveredUntil: now });
  } finally { store.close(); }
}
/** The page's refresh until the reads behind it have settled. */
async function refreshed(owner: Record<string, string>) {
  let body = null;
  for (let tries = 0; tries < 200 && !body?.codexOutside; tries++) { await Bun.sleep(50); body = await (await get("", owner)).json(); }
  return body;
}
test("the route reads a signed-in account's daily total for the owner alone, with account/usage/read and no turn", () => isolated(async ({ dir, home, now, owner, member }) => {
  const day = new Date(now - 2 * DAY).toISOString().slice(0, 10), log = path.join(dir, "codex-methods.log");
  fs.writeFileSync(path.join(home, "auth.json"), "{}", { mode: 0o600 });
  process.env.LLV_CODEX_BINARY = fakeCodex(dir, day, log);
  seedCounted(day, now);
  const answer = await get("", member);
  expect(answer.status).toBe(200);
  const refused = await answer.text();
  expect(JSON.parse(refused).codexOutside).toBeNull();
  expect(refused).not.toContain("Codex · ");
  expect(fs.existsSync(log)).toBe(false);
  // The first answer does not wait for the read; a later refresh carries it.
  const first = await get("", owner);
  expect(first.status).toBe(200);
  expect((await first.json()).codexOutside).toBeNull();
  const body = await refreshed(owner);
  expect(body.codexOutside.accounts).toEqual([{ keys: ["codex:default"], names: ["Codex · Main"], days: [{ date: day, tokens: 6_000_000, final: true }], missing: 6, provisional: [], ambiguous: false }]);
  expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["initialize", "initialized", "account/usage/read"]);
}), 60_000);
test("invalid date in one home preserves the other estimate", () => isolated(async ({ dir, home, now, owner }) => {
  const day = new Date(now - 2 * DAY).toISOString().slice(0, 10), log = path.join(dir, "codex-methods.log");
  const broken = createManagedCodexAccount("Broken");
  for (const at of [home, broken.home]) fs.writeFileSync(path.join(at, "auth.json"), "{}", { mode: 0o600 });
  // In the asked window by its letters, and a day that does not exist.
  fs.writeFileSync(path.join(broken.home, "day"), `${day.slice(0, 7)}-32`);
  process.env.LLV_CODEX_BINARY = fakeCodex(dir, day, log);
  seedCounted(day, now);
  const reads = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(line => line === "account/usage/read").length : 0;
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    let body = await refreshed(owner);
    for (let tries = 0; tries < 200 && (reads() < 2 || !logged.mock.calls.length); tries++) await Bun.sleep(50);
    expect(reads()).toBe(2);
    body = await (await get("", owner)).json();
    expect(body.codexOutside.accounts).toEqual([
      { keys: ["codex:default"], names: ["Codex · Main"], days: [{ date: day, tokens: 6_000_000, final: true }], missing: 6, provisional: [], ambiguous: false },
      { keys: [`codex:${broken.id}`], names: ["Codex · Broken"], days: null, missing: 7, provisional: [], ambiguous: false },
    ]);
  } finally { logged.mockRestore(); }
}), 60_000);
/* The route is served by a process of its own (route.child.ts), so this one can hold the version probe and watch it. */
test("a held version probe leaves the Viewer responsive", () => isolated(async ({ dir, home, now, owner }) => {
  const day = new Date(now - 2 * DAY).toISOString().slice(0, 10), log = path.join(dir, "codex-methods.log");
  const held = path.join(dir, "probe.pid"), release = path.join(dir, "release");
  fs.writeFileSync(path.join(home, "auth.json"), "{}", { mode: 0o600 });
  const codex = fakeCodex(dir, day, log);
  // The probe names its process, then stays until it is released, whatever signal a caller's own timeout sends.
  fs.writeFileSync(codex, fs.readFileSync(codex, "utf8").replace('if (process.argv.includes("--version")) {', `if (process.argv.includes("--version")) {
  fs.writeFileSync(${JSON.stringify(`${held}.new`)}, String(process.pid)); fs.renameSync(${JSON.stringify(`${held}.new`)}, ${JSON.stringify(held)});
  while (!fs.existsSync(${JSON.stringify(release)})) Bun.sleepSync(10);`));
  seedCounted(day, now);
  resetTeamStoreForTests();
  const server = Bun.spawn([process.execPath, path.join(import.meta.dir, "route.child.ts")], { env: { ...process.env, LLV_CODEX_BINARY: codex }, stdout: "pipe", stderr: "inherit" });
  try {
    const lines = server.stdout.getReader();
    const origin = `http://127.0.0.1:${Number(new TextDecoder().decode((await lines.read()).value))}`;
    const estimate = async () => (await (await fetch(`${origin}/api/activity/tokens?range=7d`, { headers: owner })).json()).codexOutside;
    const first = estimate();
    while (!fs.existsSync(held)) await Bun.sleep(10);
    const probe = Number(fs.readFileSync(held, "utf8"));
    // Another reader is answered while the probe runs: a loop that waited for it would answer only after its end.
    expect(await (await fetch(`${origin}/ping`, { signal: AbortSignal.timeout(20_000) })).text()).toBe("pong");
    expect(() => process.kill(probe, 0)).not.toThrow();
    expect(fs.existsSync(release)).toBe(false);
    expect(await first).toBeNull();
    fs.writeFileSync(release, "");
    let body = null;
    for (let tries = 0; tries < 200 && !body; tries++) { await Bun.sleep(50); body = await estimate(); }
    expect(body.accounts[0].days).toEqual([{ date: day, tokens: 6_000_000, final: true }]);
  } finally { fs.writeFileSync(release, ""); server.kill(); await server.exited; }
}), 60_000);
