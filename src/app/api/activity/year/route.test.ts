import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "year-route-"));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = root;
const { NextRequest } = await import("next/server");
const { GET } = await import("./route");
const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
const { mintSession, MEMBER_COOKIE } = await import("@/lib/team/sessions");
const { internalServiceHeaders } = await import("@/lib/agent/operatorAuthority");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
const { ActivityStore, activityStorePath } = await import("@/lib/activity/store");
afterAll(() => {
  resetTeamStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { force: true, recursive: true });
});

const get = (headers: Record<string, string> = {}, query = "") =>
  GET(new NextRequest("http://127.0.0.1/api/activity/year" + query, { headers: { host: "127.0.0.1", ...headers } }));

test("solo, team owner, cold and cached refusals, session revoked during the snapshot and generic read failure", async () => {
  const missing = await get();
  expect(missing.status).toBe(200);
  expect(await missing.json()).toMatchObject({ fleet: null, usage: null, partial: false });
  const file = activityStorePath();
  expect(fs.existsSync(file)).toBe(false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const legacy = new Database(file, { create: true });
  try {
    legacy.exec('PRAGMA user_version=1; CREATE TABLE activity_turns (start INTEGER, "end" INTEGER)');
    const start = Date.UTC(2026, 0, 1);
    legacy.query("INSERT INTO activity_turns VALUES (?, ?)").run(start, start + 3600000);
  } finally { legacy.close(); }
  const original = fs.readFileSync(file);
  const unsupported = await get();
  expect(unsupported.status).toBe(503);
  expect(unsupported.headers.get("cache-control")).toBe("no-store");
  expect(await unsupported.json()).toBeNull();
  expect(fs.readFileSync(file).equals(original)).toBe(true);
  fs.unlinkSync(file);
  const store = ActivityStore.open();
  store.close();
  const agent = { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) };
  const service = internalServiceHeaders("probe");
  const threats = async (browser: Record<string, string>) => {
    for (const extra of [agent, service, { origin: "https://invalid.example", "sec-fetch-site": "cross-site" }]) {
      const response = await get({ ...browser, ...extra });
      expect(response.status).toBe(403);
      expect(await response.json()).toBeNull();
    }
    for (const query of ["?member=all", "?host=remote", "?year=2000", "?tz=UTC", "?project=x"]) {
      expect((await get(browser, query)).status).toBe(400);
    }
  };
  await threats({});
  const team = teamStore(), now = Date.now();
  function login(role: "member" | "owner", letter: string) {
    const id = "m_" + letter.repeat(32);
    team.insertMember({ id, role, name: role, status: "active", color: "teal", telegram: null,
      createdAt: new Date(now).toISOString(), createdBy: "claim", revokedAt: null });
    const { value, session } = mintSession(team, id, "claim", { surface: "desktop", browser: "chrome" }, now);
    return { headers: { cookie: MEMBER_COOKIE + "=" + value }, session };
  }
  const owner = login("owner", "a"), member = login("member", "b");
  await threats(owner.headers);
  for (let i = 0; i < 2; i++) {
    expect((await get()).status).toBe(403);
    expect((await get(member.headers)).status).toBe(403);
    const response = await get(owner.headers);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain(root);
    await threats(owner.headers);
  }
  const pending = get(owner.headers);
  team.revokeSession(owner.session.id, new Date(now).toISOString());
  expect((await pending).status).toBe(403);
  expect((await get(owner.headers)).status).toBe(403);
  fs.writeFileSync(activityStorePath(), root);
  const failed = await get(login("owner", "c").headers);
  expect(failed.status).toBe(503);
  expect(await failed.json()).toBeNull();
});
