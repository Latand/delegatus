import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { ensureSelf } from "@/lib/links/self";
import { sha, writeGrants } from "@/lib/links/state";
import { DELETE } from "./[...path]/route";

const prior = Object.fromEntries(["LLV_STATE_DIR", "XDG_CONFIG_HOME", "LLV_TOKEN", "DELEGATUS_ALLOWED_HOSTS"].map(key => [key, process.env[key]]));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "peer-origin-route-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.LLV_TOKEN = "fixture";
process.env.DELEGATUS_ALLOWED_HOSTS = "peer-a.example.test peer-b.example.test";
const fixtureUuid = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const install = fixtureUuid("1");
const grantId = fixtureUuid("2");
const secret = "A".repeat(43);

function seedGrant() {
  ensureSelf();
  writeGrants({ v: 1, codes: [], grants: [{ id: grantId, hash: sha(secret), install, label: "fixture", scopes: ["board:sync"], created: 0, lastUsed: null, requests: 0, movedAt: null, flushedAt: null }] });
}

function request(origin?: string) {
  return new NextRequest("https://peer-b.example.test/api/peer/v1/grant", {
    method: "DELETE", headers: { host: "peer-b.example.test", "x-delegatus-peer": `${grantId}.${secret}`, ...(origin ? { origin } : {}) },
  });
}

afterEach(() => {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test("peer pairing writes reject mismatched browser Origin and preserve authenticated matching and headerless calls", async () => {
  seedGrant();
  const context = { params: Promise.resolve({ path: ["grant"] }) };
  expect((await DELETE(request("https://peer-a.example.test"), context)).status).toBe(403);
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "links/grants.json"))).toBe(true);
  expect((await DELETE(request("https://peer-b.example.test"), context)).status).toBe(200);
  seedGrant();
  expect((await DELETE(request(), context)).status).toBe(200);
});
