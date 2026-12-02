import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { teamGate } from "@/lib/team/gate";
import { OPERATOR_COOKIE } from "@/lib/agent/operatorSession";
import { createHash } from "node:crypto";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import * as reportPolicy from "./route";

const ORIGIN = "http://localhost";
let directory: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "report-policy-"));
  process.env.LLV_STATE_DIR = directory;
});
afterEach(() => {
  resetTeamStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(directory, { recursive: true, force: true });
});

const policyRequest = (enabled?: unknown, headers: Record<string, string> = {}) => new NextRequest(`${ORIGIN}/api/operator/settings/issue-report-policy`, {
  method: enabled === undefined ? "GET" : "PUT", headers: { origin: ORIGIN, host: "localhost", ...headers },
  ...(enabled === undefined ? {} : { body: JSON.stringify({ enabled, changedBy: { kind: "legatus" } }) }),
});

test("the issue-report policy is separate and only the owner can write it", async () => {
  const previousViewer = process.env.LLV_TOKEN;
  const previousOperator = process.env.DELEGATUS_OPERATOR_TOKEN;
  delete process.env.LLV_TOKEN;
  const credential = createHash("sha256").update("report policy fixture").digest("hex");
  process.env.DELEGATUS_OPERATOR_TOKEN = credential;
  try {
    const page = new NextRequest(ORIGIN, { headers: { host: "localhost", accept: "text/html" } });
    const issued = teamGate(page, { bearerAuthenticated: false })?.cookies.get(OPERATOR_COOKIE);
    expect(issued).toBeDefined();
    const cookie = `${OPERATOR_COOKIE}=${issued!.value}`;
    expect((await reportPolicy.PUT(policyRequest(true, { cookie }))).status).toBe(403);
    const browser = { cookie, "x-llv-operator-token": credential };
    expect(await reportPolicy.GET(policyRequest(undefined, browser)).json()).toEqual({ policy: null });
    expect((await reportPolicy.PUT(policyRequest("true", browser))).status).toBe(400);
    expect((await reportPolicy.PUT(policyRequest(true))).status).toBe(403);
    expect((await reportPolicy.PUT(policyRequest(true, { ...browser, origin: "http://evil.invalid" }))).status).toBe(403);
    const agent = { ...browser, "x-llv-spawn-capability": "a".repeat(43) };
    expect((await reportPolicy.PUT(policyRequest(true, agent))).status).toBe(403);
    expect(reportPolicy.GET(policyRequest(undefined, agent)).status).toBe(403);
    expect(await reportPolicy.GET(policyRequest(undefined, browser)).json()).toEqual({ policy: null });
    const result = await reportPolicy.PUT(policyRequest(true, browser));
    expect(result.status).toBe(200);
    const { policy } = await result.json();
    expect(policy).toMatchObject({ enabled: true, changedBy: { kind: "operator" } });
    expect(await reportPolicy.GET(policyRequest(undefined, browser)).json()).toEqual({ policy });
    expect((await reportPolicy.PUT(policyRequest(false, agent))).status).toBe(403);
    expect(await (await reportPolicy.PUT(policyRequest(false, browser))).json()).toMatchObject({ policy: { enabled: false } });
  } finally {
    if (previousViewer === undefined) delete process.env.LLV_TOKEN;
    else process.env.LLV_TOKEN = previousViewer;
    if (previousOperator === undefined) delete process.env.DELEGATUS_OPERATOR_TOKEN;
    else process.env.DELEGATUS_OPERATOR_TOKEN = previousOperator;
  }
});

test("the team owner can change the report policy and a member cannot", async () => {
  const store = teamStore();
  const owner = { id: "owner-fixture", name: "Owner", role: "owner" as const, status: "active" as const,
    color: "teal" as const, telegram: null, createdAt: "2026-10-01T00:00:00.000Z", createdBy: "claim", revokedAt: null };
  const member = { ...owner, id: "member-fixture", name: "Member", role: "member" as const };
  store.insertMember(owner);
  store.insertMember(member);
  const credentials = (id: string) => ({
    cookie: `${MEMBER_COOKIE}=${mintSession(store, id, "passkey", { surface: "desktop", browser: "other" }).value}`,
  });
  expect((await reportPolicy.PUT(policyRequest(true, credentials(member.id)))).status).toBe(403);
  expect(await (await reportPolicy.PUT(policyRequest(true, credentials(owner.id)))).json()).toMatchObject({
    policy: { enabled: true, changedBy: { kind: "member", memberId: owner.id } },
  });
});
