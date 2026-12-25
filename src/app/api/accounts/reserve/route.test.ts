import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { PATCH } from "./route";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { createManagedCodexAccount } from "@/lib/accounts/codex";
import { accountReserves } from "@/lib/accounts/accountReserve";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { OPERATOR_COOKIE, soloBrowserSession } from "@/lib/agent/operatorSession";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "reserve-route-"));
const previous = { state: process.env.LLV_STATE_DIR, operator: process.env.DELEGATUS_OPERATOR_TOKEN };
process.env.LLV_STATE_DIR = path.join(root, "state");
// Composed fixture proof, held in-process and absent from published text.
const proof = ["operator", "fixture", "proof"].join("-");
process.env.DELEGATUS_OPERATOR_TOKEN = proof;
afterAll(() => {
  closeAgentRegistryForTests();
  setCallerConversationResolverForTests(null);
  if (previous.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous.state;
  if (previous.operator === undefined) delete process.env.DELEGATUS_OPERATOR_TOKEN; else process.env.DELEGATUS_OPERATOR_TOKEN = previous.operator;
  fs.rmSync(root, { recursive: true, force: true });
});
const request = (body: unknown, headers: Record<string, string> = {}) => new NextRequest("http://localhost/api/accounts/reserve", {
  method: "PATCH", headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});

test("only a verified operator sets an account reserve; agents, MCP and other origins cannot", async () => {
  const account = createManagedCodexAccount("Reserve route fixture");
  const body = { engine: "codex", accountId: account.id, reserve: { shape: "ceiling", percent: 85, daytime: { start: 8, end: 23 } } };
  expect((await PATCH(request(body))).status).toBe(403);
  expect((await PATCH(request(body, { ...internalServiceHeaders("mcp") }))).status).toBe(403);
  expect((await PATCH(request(body, { "x-llv-operator-token": proof, ...internalServiceHeaders("mcp") }))).status).toBe(403);
  setCallerConversationResolverForTests(() => "conversation_reserve-fixture");
  expect((await PATCH(request(body, { "x-llv-operator-token": proof, "x-llv-spawn-capability": "a".repeat(43) }))).status).toBe(403);
  setCallerConversationResolverForTests(null);
  expect((await PATCH(request(body, { "x-llv-operator-token": proof, origin: "https://elsewhere.invalid" }))).status).toBe(403);
  expect(accountReserves()).toEqual([]);

  for (const bad of [
    { ...body, reserve: { shape: "ceiling", percent: 100, daytime: null } },
    { ...body, reserve: { shape: "ceiling", percent: "85", daytime: null } },
    { ...body, reserve: { shape: "floor", percent: 85, daytime: null } },
    { ...body, reserve: { shape: "pace", percent: 5, daytime: { start: 8, end: 8 } } },
    { ...body, engine: "copilot" },
    { engine: "codex", accountId: account.id },
  ]) expect((await PATCH(request(bad, { "x-llv-operator-token": proof }))).status).toBe(400);
  expect((await PATCH(request({ ...body, accountId: "unknown" }, { "x-llv-operator-token": proof }))).status).toBe(404);
  expect(accountReserves()).toEqual([]);

  const saved = await PATCH(request(body, { "x-llv-operator-token": proof }));
  expect(saved.status).toBe(200);
  expect(accountReserves()).toMatchObject([{ engine: "codex", accountId: account.id, shape: "ceiling", percent: 85, daytime: { start: 8, end: 23 } }]);
  expect((await PATCH(request({ ...body, reserve: { shape: "pace", percent: 5, daytime: null } }, { cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}` }))).status).toBe(200);
  expect(accountReserves()).toMatchObject([{ accountId: account.id, shape: "pace", percent: 5, daytime: null }]);
  expect((await PATCH(request({ ...body, reserve: null }, { "x-llv-operator-token": proof }))).status).toBe(200);
  expect(accountReserves()).toEqual([]);
});

test("operator proof revoked while the body is read cannot authorize the write", async () => {
  const account = createManagedCodexAccount("Revoked reserve fixture");
  const req = request({ engine: "codex", accountId: account.id, reserve: { shape: "ceiling", percent: 90, daytime: null } }, { "x-llv-operator-token": proof });
  const json = req.json.bind(req);
  req.json = async () => {
    const body = await json();
    delete process.env.DELEGATUS_OPERATOR_TOKEN;
    return body;
  };
  try {
    expect((await PATCH(req)).status).toBe(403);
    expect(accountReserves()).toEqual([]);
  } finally { process.env.DELEGATUS_OPERATOR_TOKEN = proof; }
});
