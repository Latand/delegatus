import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { NextRequest } from "next/server";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { AccountAdmissionChangedError } from "@/lib/accounts/accountMutation";
import { createManagedCodexAccount, setCodexAccountSpendCredits } from "@/lib/accounts/codex";
import { resetAccountCollectionsForTests } from "@/lib/accounts/accountsStore";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import { POST } from "./route";

const now = Date.parse("2026-07-12T10:00:00Z");
const reset = now / 1000 + 3600;
const saved = { ...process.env };
let cwd: string;

beforeEach(() => {
  setSystemTime(new Date(now));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "quota-admission-"));
  const binary = path.join(cwd, "codex-fixture");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[]'\n", { mode: 0o700 });
  Object.assign(process.env, {
    LLV_CODEX_BINARY: binary,
    LLV_STATE_DIR: path.join(cwd, "state"), LLV_CODEX_HOME: path.join(cwd, "legacy"),
    LLV_RUNTIME_HOST_SOCKET: path.join(cwd, "unused.sock"),
    LLV_SPAWN_TRANSPORT: "structured", LLV_STRUCTURED_HOSTS: "1", LLV_RUNTIME_EVENTS: "1", NEXT_PUBLIC_RUNTIME_UI: "1",
  });
  resetAccountCollectionsForTests();
});

afterEach(() => {
  closeAgentRegistryForTests();
  resetAccountCollectionsForTests();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  setSystemTime();
  fs.rmSync(cwd, { recursive: true, force: true });
});

function account(label: string) {
  const created = createManagedCodexAccount(label);
  fs.writeFileSync(path.join(created.home, "auth.json"), "{}");
  return created.id;
}

function record(accountId: string, usedPercent: number, age = 0, paid = false) {
  const at = new Date(now - age).toISOString();
  agentRegistry().recordQuotaObservation({
    engine: "codex", accountId, bootId: "fixture", authenticated: true, authCheckedAt: at, observedAt: at,
    provenance: { source: "live", reason: null, staleSince: null },
    limits: { session: null, weekly: { usedPercent, resetsAt: reset }, plan: "pro", capturedAt: (now - age) / 1000,
      ...(paid ? { credits: { hasCredits: true, balance: "10", unlimited: false } } : {}) },
    limitReached: paid,
  });
}

function launch(clientAttemptId: string) {
  const scheduled: Array<() => Promise<void>> = [];
  const dispatched: string[] = [];
  const dependencies = {
    ...POST.productionDependencies,
    preflightProtocol: async () => {},
    engineReadiness: () => "connected",
    assertStructuredRuntime: () => {},
    runtimeHostClient: () => ({} as RuntimeHostClient),
    defer: work => { scheduled.push(work); },
    spawnStructuredConversation: async ({ account, receipt }) => {
      dispatched.push(account.accountId);
      return { ok: true, target: null, path: null, effectivePermissionMode: "default",
        launchId: receipt.launchId, conversationId: receipt.conversationId, launched: true,
        retrySafe: false, initialMessage: "delivered", state: "settled" };
    },
  } satisfies typeof POST.productionDependencies;
  const post = (overrides: Partial<typeof POST.productionDependencies> = {}) => POST.withDependencies(
    new NextRequest("http://127.0.0.1/api/spawn", {
      method: "POST", headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ engine: "codex", cwd, clientAttemptId, prompt: "Inspect the fixture", mcpServers: [] }),
    }), { ...dependencies, ...overrides }).then(async response => {
      if (response.status === 500) throw new Error(await response.text());
      return response;
    });
  return { post, scheduled, dispatched, receipt: () => agentRegistry().spawnReceiptForClientAttempt(clientAttemptId) };
}

test("unpinned admission holds a paid reached-limit account until spending is approved", async () => {
  const id = account("Account A");
  const request = launch("paid_quota_fixture");
  record(id, 97, 360_000, true);
  const refused = await request.post();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "project_account_refused" });
  expect(request.scheduled).toHaveLength(0);
  expect(request.receipt()).toBeFalsy();
  setCodexAccountSpendCredits(id, true);
  expect((await request.post()).status).toBe(202);
  expect(request.scheduled).toHaveLength(1);
  await request.scheduled[0]!();
  expect(request.dispatched).toEqual([id]);
});

test("unpinned admission checks the selected account again after preflight", async () => {
  const id = account("Account A");
  record(id, 20);
  const request = launch("preflight_quota_fixture");
  const refused = await request.post({ preflightProtocol: async () => record(id, 100) });
  expect(refused.status).toBe(409);
  expect(request.scheduled).toHaveLength(0);
  expect(request.receipt()).toBeFalsy();
});

test("stranded unpinned replay holds its identity and dispatches once after recovery", async () => {
  const id = account("Account A");
  record(id, 20);
  const request = launch("replay_quota_fixture");
  const interrupted = await request.post({ assertAccountAdmission() {
    if (request.receipt()) throw new AccountAdmissionChangedError();
  } });
  expect(interrupted.status).toBe(503);
  const original = request.receipt()!;
  expect(original).toMatchObject({ accountId: id, accountPin: false, admissionOwner: null });
  const spare = account("Account B");
  record(spare, 10);
  record(id, 100, 360_000);
  expect((await POST.productionDependencies.resolveHealthySpawnAccount("codex")).accountId).toBe(spare);
  const refused = await request.post();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "project_account_refused" });
  expect(request.receipt()).toMatchObject({ launchId: original.launchId, requestDigest: original.requestDigest,
    accountId: id, state: "starting", admissionOwner: null });
  expect(request.scheduled).toHaveLength(0);
  record(id, 57);
  const recovered = await request.post();
  expect(recovered.status).toBe(202);
  expect(await recovered.json()).toMatchObject({ launchId: original.launchId });
  expect((await request.post()).status).toBe(202);
  expect(request.scheduled).toHaveLength(1);
  await request.scheduled[0]!();
  expect(request.dispatched).toEqual([id]);
});
