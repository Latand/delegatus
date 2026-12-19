import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { teamGate } from "@/lib/team/gate";
import { OPERATOR_COOKIE } from "@/lib/agent/operatorSession";
import { createHash } from "node:crypto";
import { MEMBER_COOKIE, mintSession, requestSession } from "@/lib/team/sessions";
import { completeTelegram, confirmTelegram, handleTelegramStart, startTelegram, telegramState, unlinkTelegram } from "@/lib/team/telegramSignIn";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { destinationRelay } from "@/lib/externalRelay/ownerDestination.fixture";
import { updateRelayStore } from "@/lib/externalRelay/store";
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

test("an unclaimed installation without operator proof keeps delegation off", async () => {
  const prior = [process.env.LLV_OPERATOR_TOKEN, process.env.DELEGATUS_OPERATOR_TOKEN, process.env.LLV_TOKEN];
  delete process.env.LLV_TOKEN;
  delete process.env.LLV_OPERATOR_TOKEN;
  delete process.env.DELEGATUS_OPERATOR_TOKEN;
  try {
    const page = new NextRequest(ORIGIN, { headers: { host: "localhost", accept: "text/html" } });
    const issued = teamGate(page, { bearerAuthenticated: false })?.cookies.get(OPERATOR_COOKIE);
    const cookie = OPERATOR_COOKIE + "=" + issued!.value;
    fs.writeFileSync(path.join(directory, "legatus-issue-report-policy.json"), JSON.stringify({
      enabled: true, changedBy: { kind: "operator" }, changedAt: "2026-10-01T00:00:00.000Z", revision: "legacy",
    }));
    const refusal = await reportPolicy.PUT(policyRequest(true, { cookie }));
    expect(refusal.status).toBe(403);
    expect((await refusal.json()).error).toContain("independent operator proof");
    expect(await reportPolicy.GET(policyRequest(undefined, { cookie })).json()).toEqual({ policy: null });
  } finally {
    if (prior[0] !== undefined) process.env.LLV_OPERATOR_TOKEN = prior[0];
    if (prior[1] !== undefined) process.env.DELEGATUS_OPERATOR_TOKEN = prior[1];
    if (prior[2] !== undefined) process.env.LLV_TOKEN = prior[2];
  }
});

test("a team owner also needs independent proof to enable the report policy", async () => {
  setSystemTime(new Date("2026-10-26T12:00:00.000Z"));
  const store = teamStore();
  const owner = { id: "owner-fixture", name: "Owner", role: "owner" as const, status: "active" as const,
    color: "teal" as const, telegram: null, createdAt: "2026-10-01T00:00:00.000Z", createdBy: "claim", revokedAt: null };
  const member = { ...owner, id: "member-fixture", name: "Member", role: "member" as const };
  store.insertMember(owner);
  store.insertMember(member);
  const credentials = (id: string) => ({
    cookie: `${MEMBER_COOKIE}=${mintSession(teamStore(), id, "passkey", { surface: "desktop", browser: "other" }).value}`,
  });
  const credential = createHash("sha256").update("team proof fixture").digest("hex");
  const prior = process.env.DELEGATUS_OPERATOR_TOKEN;
  process.env.DELEGATUS_OPERATOR_TOKEN = credential;
  try {
    const refused = await reportPolicy.PUT(policyRequest(true, credentials(owner.id)));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toContain("separately configured operator token");
    expect((await reportPolicy.PUT(policyRequest(true, { ...credentials(member.id), "x-llv-operator-token": credential }))).status).toBe(403);
    expect(await (await reportPolicy.PUT(policyRequest(true, { ...credentials(owner.id), "x-llv-operator-token": credential }))).json()).toMatchObject({
      policy: { enabled: true, changedBy: { kind: "member", memberId: owner.id } },
    });
    const relay = destinationRelay();
    updateRelayStore(state => ({ ...state, relays: [relay] }));
    const device = { surface: "desktop", browser: "other" } as const;
    const confirmed = (purpose: "link" | "sign-in", userId: number) => {
      const { challenge, link } = startTelegram(store, purpose, purpose === "link" ? owner.id : null, device);
      const reply = handleTelegramStart(store, { id: userId }, link);
      const digits = /\b(\d{3}) (\d{3})\b/.exec(reply ?? "")!;
      expect(confirmTelegram(store, challenge, digits[1]! + digits[2]!)).toMatchObject({
        state: purpose === "link" ? "linked" : "confirmed",
      });
      return challenge;
    };
    const previousAccount = Number(relay.owner.id) + 1;
    confirmed("link", previousAccount);
    const stale = completeTelegram(store, confirmed("sign-in", previousAccount), device);
    const pending = confirmed("sign-in", previousAccount);
    setSystemTime(new Date("2026-10-26T12:01:00.000Z"));
    const pairedAccount = Number(relay.owner.id);
    confirmed("link", pairedAccount);
    const sameClockSession = completeTelegram(store, confirmed("sign-in", pairedAccount), device);
    const replacedLink = confirmed("sign-in", pairedAccount);
    confirmed("link", pairedAccount);
    const unlinked = confirmed("sign-in", pairedAccount);
    unlinkTelegram(store, store.member(owner.id)!);
    expect(telegramState(store, store.challenge(unlinked.id)!)).toEqual({ state: "expired" });
    confirmed("link", pairedAccount);
    const legacy = mintSession(store, owner.id, "telegram", device);
    const paired = completeTelegram(store, confirmed("sign-in", pairedAccount), device);
    resetTeamStoreForTests();
    const pairedOwner = { cookie: MEMBER_COOKIE + "=" + paired.cookie };
    delete process.env.DELEGATUS_OPERATOR_TOKEN;
    for (const obsolete of [pending, replacedLink, unlinked]) {
      expect(telegramState(teamStore(), teamStore().challenge(obsolete.id)!)).toEqual({ state: "expired" });
      expect(() => completeTelegram(teamStore(), obsolete, device)).toThrow("Telegram has not confirmed this sign-in");
    }
    for (const oldCookie of [stale.cookie, sameClockSession.cookie, legacy.value]) {
      const request = policyRequest(false, { cookie: MEMBER_COOKIE + "=" + oldCookie });
      expect(requestSession(request)?.member.id).toBe(owner.id);
      expect((await reportPolicy.PUT(request)).status).toBe(403);
    }
    expect(await reportPolicy.GET(policyRequest(undefined, pairedOwner)).json()).toMatchObject({ policy: { enabled: true } });
    updateRelayStore(state => ({ ...state, relays: [{ ...relay, targets: relay.targets.map(target => ({ ...target, enabled: false })) }] }));
    const disabled = await reportPolicy.PUT(policyRequest(false, pairedOwner));
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({ policy: { enabled: false, changedBy: { kind: "member", memberId: owner.id } } });
    expect((await reportPolicy.PUT(policyRequest(true, credentials(owner.id)))).status).toBe(403);
    expect((await reportPolicy.PUT(policyRequest(true, pairedOwner))).status).toBe(200);
    updateRelayStore(state => ({ ...state, relays: [{ ...relay, paused: true }] }));
    expect((await reportPolicy.PUT(policyRequest(false, pairedOwner))).status).toBe(403);
  } finally {
    setSystemTime();
    if (prior === undefined) delete process.env.DELEGATUS_OPERATOR_TOKEN;
    else process.env.DELEGATUS_OPERATOR_TOKEN = prior;
  }
});
