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
  expect(await (await get()).json()).toMatchObject({ ok: true, locale: null, timeZone: null, commitAttribution: null, protectCommitEmail: null, commitAccount: { state: "unresolved" } });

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

test("the owner API persists an explicit opt-in and refreshes the account only while enabled", async () => {
  const refresh = spyOn(forgeCommitAccount, "resolveForgeCommitAccount").mockResolvedValue(fixtureForgeAccount as never);
  try {
    expect(await (await get("?refreshCommitAccount=1")).json()).toMatchObject({ protectCommitEmail: null });
    expect((await put({ protectCommitEmail: "true" })).status).toBe(400);
    expect((await put({ protectCommitEmail: true }, "http://evil.invalid")).status).toBe(403);
    expect(await (await get()).json()).toMatchObject({ protectCommitEmail: null });
    expect(await (await put({ protectCommitEmail: true })).json()).toMatchObject({ protectCommitEmail: { value: true } });
    seedForgeCommitAccount(SANDBOX);
    expect(await (await get()).json()).toMatchObject({ protectCommitEmail: { value: true } });
    expect(await (await get()).json()).toMatchObject({ commitAccount: { state: "resolved", login: fixtureForgeAccount.login } });
    expect(refresh).not.toHaveBeenCalled();
    expect(await (await get("?refreshCommitAccount=1")).json()).toMatchObject({ commitAccount: { state: "resolved", login: fixtureForgeAccount.login } });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith({ forceRefresh: true });
    expect(await (await put({ protectCommitEmail: false })).json()).toMatchObject({ protectCommitEmail: { value: false } });
    expect(await (await get("?refreshCommitAccount=1")).json()).toMatchObject({ protectCommitEmail: { value: false } });
    expect(refresh).toHaveBeenCalledTimes(1);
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

test("the disk cleaner switch round-trips, reports a forcing environment and re-enabling ends the back-off", async () => {
  const { passState, recordPass } = await import("@/lib/maintenance/passLedger");
  const previous = process.env.LLV_CLEANER;
  delete process.env.LLV_CLEANER;
  try {
    expect((await put({ diskCleaner: "off" })).status).toBe(400);
    expect((await put({ diskCleaner: false }, "http://evil.invalid")).status).toBe(403);
    recordPass("disk-cleaner", { at: new Date().toISOString(), outcome: "failed", removed: 0, errors: 1 }, { scope: "fixture:on" });
    expect(await (await put({ diskCleaner: false })).json()).toMatchObject({ diskCleaner: { value: false }, diskCleanerEnvironment: null });
    expect(passState("disk-cleaner").notBefore).not.toBeNull();
    expect(await (await put({ diskCleaner: true })).json()).toMatchObject({ diskCleaner: { value: true } });
    expect(passState("disk-cleaner")).toMatchObject({ failures: 0, notBefore: null });
    process.env.LLV_CLEANER = "off";
    expect(await (await get()).json()).toMatchObject({ diskCleaner: { value: true },
      diskCleanerMode: "off", diskCleanerEnvironment: { mode: "off", variable: "LLV_CLEANER" } });
  } finally {
    if (previous === undefined) delete process.env.LLV_CLEANER; else process.env.LLV_CLEANER = previous;
  }
});

test("the settings answer the cleaner's effective mode under either override, as the System panel states it", async () => {
  const { cleanerPanelState } = await import("@/lib/cleaner/mode");
  const keys = ["LLV_CLEANER", "LLV_TEMP_SWEEP"] as const;
  const previous = keys.map(key => process.env[key]);
  const cases = [
    [{}, "on", null, "on"],
    [{ LLV_TEMP_SWEEP: "on" }, "on", null, "on"],
    [{ LLV_TEMP_SWEEP: "off" }, "off", { mode: "off", variable: "LLV_TEMP_SWEEP" }, "forced-off"],
    [{ LLV_TEMP_SWEEP: "dry-run" }, "dry-run", { mode: "dry-run", variable: "LLV_TEMP_SWEEP" }, "dry-run"],
    [{ LLV_CLEANER: "dry-run" }, "dry-run", { mode: "dry-run", variable: "LLV_CLEANER" }, "dry-run"],
    // `LLV_CLEANER` speaks first.
    [{ LLV_CLEANER: "dry-run", LLV_TEMP_SWEEP: "off" }, "dry-run", { mode: "dry-run", variable: "LLV_CLEANER" }, "dry-run"],
    [{ LLV_CLEANER: "off", LLV_TEMP_SWEEP: "dry-run" }, "off", { mode: "off", variable: "LLV_CLEANER" }, "forced-off"],
  ] as const;
  try {
    for (const [environment, mode, override, panel] of cases) {
      for (const key of keys) delete process.env[key];
      Object.assign(process.env, environment);
      for (const enabled of [true, false]) {
        await put({ diskCleaner: enabled });
        expect(await (await get()).json()).toMatchObject({ diskCleaner: { value: enabled },
          diskCleanerMode: enabled ? mode : "off", diskCleanerEnvironment: override });
        expect(cleanerPanelState(process.env, enabled)).toBe(panel === "forced-off" || enabled ? panel : "off");
      }
    }
  } finally {
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test("settings report the cleaner off when the stored switch is malformed", async () => {
  const file = path.join(SANDBOX, "operator-settings.json");
  const prior = fs.existsSync(file) ? fs.readFileSync(file) : null;
  try {
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, diskCleaner: { value: "on" } }));
    expect(await (await get()).json()).toMatchObject({ diskCleaner: null, diskCleanerMode: "off" });
  } finally {
    if (prior) fs.writeFileSync(file, prior);
    else fs.rmSync(file, { force: true });
  }
});
