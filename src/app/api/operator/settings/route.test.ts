import { fixtureForgeAccount, seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import * as forgeCommitAccount from "@/lib/git/forgeCommitAccount";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { resetOperatorSettingsForTests } from "@/lib/operator/settings";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";

/* docs/design/orchestrator-reports.md §4.2: the client writes the interface
   language and the time zone here, and the server keeps a choice over a
   detection. A sandboxed state directory, pinned before the store loads. */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-operator-settings-route-"));
const ORIGINAL_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = SANDBOX;

const { GET, PUT } = await import("./route");

afterAll(() => {
  if (ORIGINAL_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = ORIGINAL_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

const ORIGIN = "http://127.0.0.1:8899";
const get = (query = "") => GET(new NextRequest(`${ORIGIN}/api/operator/settings${query}`));
const put = (body: unknown, origin = ORIGIN, credentials: Record<string, string> = {}) => PUT(new NextRequest(`${ORIGIN}/api/operator/settings`, {
  method: "PUT",
  headers: { "content-type": "application/json", origin, host: "127.0.0.1:8899", ...credentials },
  body: JSON.stringify(body),
}));

test("nothing is set until a client writes; a detection is kept until a choice replaces it, and never after", async () => {
  expect(await (await get()).json()).toMatchObject({ ok: true, locale: null, timeZone: null, commitAttribution: null, commitAccount: { state: "unresolved" } });

  const detected = await put({ locale: "en", source: "detected", timeZone: "Europe/Kyiv" });
  expect(detected.status).toBe(200);
  expect(await detected.json()).toMatchObject({ locale: { value: "en", source: "detected" }, timeZone: { value: "Europe/Kyiv" } });

  expect((await (await put({ locale: "uk", source: "chosen" })).json()).locale).toMatchObject({ value: "uk", source: "chosen" });
  expect((await (await put({ locale: "en", source: "detected" })).json()).locale).toMatchObject({ value: "uk", source: "chosen" });
  expect((await (await get()).json()).locale.value).toBe("uk");
});

test("a malformed write is refused, and so is a cross-origin one", async () => {
  expect((await put({ locale: "de" })).status).toBe(400);
  expect((await put({ timeZone: "Not/AZone" })).status).toBe(400);
  expect((await put({})).status).toBe(400);
  expect((await put({ locale: "en" }, "http://evil.invalid")).status).toBe(403);
});

test("plain settings GET serves cached account status; only an explicit refresh asks GitHub", async () => {
  seedForgeCommitAccount(SANDBOX);
  const refresh = spyOn(forgeCommitAccount, "resolveForgeCommitAccount").mockResolvedValue(fixtureForgeAccount as never);
  try {
    expect(await (await get()).json()).toMatchObject({ commitAccount: { state: "resolved", login: fixtureForgeAccount.login } });
    expect(refresh).not.toHaveBeenCalled();
    expect(await (await get("?refreshCommitAccount=1")).json()).toMatchObject({ commitAccount: { state: "resolved", login: fixtureForgeAccount.login } });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith({ forceRefresh: true });
  } finally { refresh.mockRestore(); }
});

test("the attribution opt-out round-trips and only accepts booleans", async () => {
  expect((await put({ commitAttribution: "false" })).status).toBe(400);
  expect((await put({ commitAttribution: false }, "http://evil.invalid")).status).toBe(403);
  seedForgeCommitAccount(SANDBOX);
  const saved = await put({ commitAttribution: false });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ commitAttribution: { value: false } });
  expect(await (await get()).json()).toMatchObject({
    commitAttribution: { value: false }, commitAccount: { state: "resolved", login: fixtureForgeAccount.login },
  });
});

test("the owner alone can turn Legatus decisions on and off for this installation", async () => {
  const browser = { cookie: `llv_operator=${soloBrowserSession()}`, "sec-fetch-site": "same-origin" };
  expect(await (await get()).json()).toMatchObject({ legatus: null });
  expect((await put({ legatusEnabled: "true" }, ORIGIN, browser)).status).toBe(400);
  expect((await put({ legatusEnabled: true })).status).toBe(403);
  expect((await put({ legatusEnabled: true }, "http://evil.invalid", browser)).status).toBe(403);
  expect((await put({ legatusEnabled: true }, ORIGIN, { ...browser, "x-llv-spawn-capability": "unknown" })).status).toBe(403);
  setCallerConversationResolverForTests(() => "conversation_legatus_fixture");
  try {
    expect((await put({ legatusEnabled: true }, ORIGIN, { ...browser, "x-llv-spawn-capability": "a".repeat(43) })).status).toBe(403);
  } finally { setCallerConversationResolverForTests(null); }
  expect(await (await get()).json()).toMatchObject({ legatus: null });
  const on = await put({ legatusEnabled: true, changedBy: { kind: "member", memberId: "untrusted" } }, ORIGIN, browser);
  expect(on.status).toBe(200);
  const enabled = (await on.json()).legatus;
  expect(enabled).toMatchObject({ enabled: true, changedBy: { kind: "operator" }, changedAt: expect.any(String) });
  resetOperatorSettingsForTests();
  await put({ locale: "en", source: "chosen" });
  expect((await (await get()).json()).legatus).toEqual(enabled);
  expect((await put({ legatusEnabled: false })).status).toBe(403);
  expect(await (await put({ legatusEnabled: false }, ORIGIN, browser)).json()).toMatchObject({
    legatus: { enabled: false, changedBy: { kind: "operator" } },
  });
});

test("a team owner can change Legatus decisions and the member cannot", async () => {
  const store = teamStore();
  const owner = { id: "owner-fixture", name: "Owner", role: "owner" as const, status: "active" as const,
    color: "teal" as const, telegram: null, createdAt: "2026-10-01T00:00:00.000Z", createdBy: "claim", revokedAt: null };
  const member = { ...owner, id: "member-fixture", name: "Member", role: "member" as const };
  store.insertMember(owner);
  store.insertMember(member);
  const credentials = (id: string) => ({
    cookie: `${MEMBER_COOKIE}=${mintSession(store, id, "passkey", { surface: "desktop", browser: "other" }).value}`,
  });
  try {
    expect((await put({ legatusEnabled: true }, ORIGIN, credentials(member.id))).status).toBe(403);
    const response = await put({ legatusEnabled: true }, ORIGIN, credentials(owner.id));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ legatus: { enabled: true, changedBy: { kind: "member", memberId: owner.id } } });
  } finally { resetTeamStoreForTests(); }
});
