import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { claimInstall, revokeMember } from "@/lib/team/members";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { PHONE_OPENS_FILE } from "@/lib/view/phoneOpenLog";

import { POST } from "./route";

const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const DESKTOP = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const report = { schemaVersion: 1, saved: true, ms: 4568, hidden: false };
const before = process.env.LLV_STATE_DIR;
let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-open-"));
  process.env.LLV_STATE_DIR = dir;
  resetTeamStoreForTests();
});
afterEach(() => {
  resetTeamStoreForTests();
  if (before === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (body: unknown, headers: Record<string, string> = {}) => POST(new NextRequest("http://127.0.0.1:3000/api/view/phone-open?p=atlas", {
  method: "POST",
  headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json", "user-agent": PHONE, ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
}));
const rows = () => {
  const file = path.join(dir, PHONE_OPENS_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>) : [];
};

test("an open is kept as five plain facts and nothing about who, where or what", async () => {
  const response = await post(report);
  expect(await response.json()).toEqual({ ok: true, recorded: true });
  expect(rows()).toEqual([{ at: expect.any(Number), owner: true, saved: true, ms: 4568, hidden: false }]);
  const file = path.join(dir, PHONE_OPENS_FILE);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("a team tells the owner's opens from a member's, and nobody else can write", async () => {
  const store = teamStore();
  const device = { surface: "phone", browser: "safari" } as const;
  const owner = claimInstall(store, "Owner", device);
  const other = { ...owner.member, id: `${owner.member.id.slice(0, -1)}${owner.member.id.endsWith("0") ? "1" : "0"}`, name: "Member", role: "member" as const };
  store.insertMember(other);
  const session = mintSession(store, other.id, "claim", device).value;
  expect((await post(report, { cookie: `${MEMBER_COOKIE}=${owner.cookie}` })).status).toBe(200);
  expect((await post({ ...report, saved: false }, { cookie: `${MEMBER_COOKIE}=${session}` })).status).toBe(200);
  expect(rows().map((row) => [row.owner, row.saved])).toEqual([[true, true], [false, false]]);

  expect((await post(report)).status).toBe(401);
  expect((await post(report, { cookie: `${MEMBER_COOKIE}=forged` })).status).toBe(401);
  revokeMember(store, owner.member, other);
  expect((await post(report, { cookie: `${MEMBER_COOKIE}=${session}` })).status).toBe(401);
  expect(rows()).toHaveLength(2);
});

test("a desktop browser is answered and not recorded", async () => {
  expect(await (await post(report, { "user-agent": DESKTOP })).json()).toEqual({ ok: true, recorded: false });
  expect(rows()).toEqual([]);
});

test.each([
  ["a key beyond the four", { ...report, title: "typed words" }],
  ["a time that is no whole number", { ...report, ms: 1.5 }],
  ["a time past ten minutes", { ...report, ms: 600_001 }],
  ["a word where a yes or no belongs", { ...report, saved: "atlas" }],
  ["another schema", { ...report, schemaVersion: 2 }],
  ["no object", [report]],
  ["no JSON", "{"],
])("%s is refused and nothing is written", async (_name, body) => {
  const response = await post(body);
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("typed words");
  expect(rows()).toEqual([]);
});

test("an oversized body and a cross-origin caller are refused", async () => {
  expect((await post(JSON.stringify({ ...report, pad: "x".repeat(512) }))).status).toBe(413);
  expect((await post(report, { origin: "http://evil.example" })).status).toBeGreaterThanOrEqual(400);
  expect(rows()).toEqual([]);
});

test("a state directory that cannot be written answers an error and names no path", async () => {
  fs.mkdirSync(path.join(dir, PHONE_OPENS_FILE));
  const response = await post(report);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(dir);
});
