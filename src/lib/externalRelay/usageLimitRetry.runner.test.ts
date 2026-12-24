import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createManagedCodexAccount } from "@/lib/accounts/codex";
import { agentRegistry } from "@/lib/agent/registry";
import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";
import { runClaimedRequest } from "./runner";
import { readAnswerRecord } from "./answers";
import { readRunLedger, type PairedRelay } from "./store";
import { sampleRequest } from "./request.fixture";
import { startTestRelay } from "./testRelay";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-usage-limit-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function codexAccount(accountId: string): AccountContext {
  const home = path.join(root, "homes", accountId);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "auth.json"), "{}");
  fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-sol" }] }));
  return { engine: "codex", accountId, kind: "managed", home, transcriptRoot: home, env: { ...process.env } };
}
const spent = codexAccount("spent");
const roomy = codexAccount("roomy");

type Call = { requested: string | null; project: string | null; unavailable: string[] };
let calls: Call[] = [];
/** What the selection answers once the refused account is passed as unavailable. */
let afterRefusal: "roomy" | "exhausted" | "same" = "roomy";
const original = accountManager.resolveHeadlessSpawn;
accountManager.resolveHeadlessSpawn = ((_engine, requested, _excluded, project, _model, unavailable) => {
  calls.push({ requested, project, unavailable: [...unavailable ?? []] });
  if (!unavailable?.includes("spent")) return { kind: "available", account: spent };
  if (afterRefusal === "exhausted") return { kind: "exhausted", resetsAt: null };
  return { kind: "available", account: afterRefusal === "roomy" ? roomy : spent };
}) as typeof original;
afterAll(() => { accountManager.resolveHeadlessSpawn = original; });

const launches = path.join(root, "launches.log");
beforeEach(() => { calls = []; afterRefusal = "roomy"; fs.rmSync(launches, { force: true }); });

/** A Codex CLI stand-in: the account is the last segment of its CODEX_HOME,
    and every account but "roomy" is refused for its usage limit. */
function cli(refusal: string) {
  const file = path.join(root, `cli-${crypto.randomUUID()}`);
  fs.writeFileSync(file, `#!/usr/bin/env bun
const fs = require("node:fs");
const a = process.argv.slice(2); await Bun.stdin.text();
const account = (process.env.CODEX_HOME ?? "").split("/").pop();
fs.appendFileSync(${JSON.stringify(launches)}, account + "\\n");
if (account !== "roomy") { console.log(JSON.stringify({ type: "turn.failed", error: { message: ${JSON.stringify(refusal)} } })); process.exit(1); }
await Bun.write(a[a.indexOf("--output-last-message") + 1], JSON.stringify({ action: "reply", text: "Hi", reply_to: "m1" }));
`);
  fs.chmodSync(file, 0o700);
  return file;
}

function relay(api_base: string, project: string | null): PairedRelay {
  return {
    id: "relay_usage", origin: api_base.replace(/\/v1$/, ""), api_base, name: "Test", description: "Test",
    credential: "x".repeat(43),
    owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    pairedAt: new Date().toISOString(), paused: false,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    targets: [{ id: "target_1", name: "Target", answered_by: "install", fallback: "service", enabled: true,
      engine: "codex", model: "gpt-6-sol", effort: "low", project, concurrency: 1, hardCapMinutes: 1 }],
  };
}

async function ask(requestId: string, refusal: string, project: string | null = "project-relay") {
  const completed: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completed.push(body);
    return { body: req.url?.endsWith("/complete") ? { status: "accepted", duplicate: false } : { status: "ok" } };
  });
  try {
    const paired = relay(`${server.origin}/v1`, project);
    const outcome = await runClaimedRequest(paired, { ...sampleRequest, request_id: requestId }, undefined, { command: cli(refusal), leaseWorker: false });
    const record = readAnswerRecord(paired.id, "target_1", requestId);
    return { outcome, completed, record, ran: fs.existsSync(launches) ? fs.readFileSync(launches, "utf8").trim().split("\n") : [] };
  } finally { await server.close(); }
}

const WALL = "You've hit your usage limit. Upgrade to Pro or try again in 5 days.";

test("a relay answer the provider refused for its usage limit runs once more on another allowed account", async () => {
  const { outcome, ran, record } = await ask("rq_usage_retry", WALL);
  expect(outcome).toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Hi" } });
  expect(ran).toEqual(["spent", "roomy"]);
  // The rerun asks the same selection, scoped to the target's project, with the refused account unavailable.
  expect(calls.at(-1)).toEqual({ requested: null, project: "project-relay", unavailable: ["spent"] });
  expect(record?.quotaRetry).toEqual({ from: "spent", to: "roomy" });
  expect(readRunLedger().runs).toEqual([]);
});

test("a failure that is not a usage limit is not rerun", async () => {
  const { outcome, ran, record } = await ask("rq_usage_other", "unexpected status 500 from the provider");
  expect(outcome).toMatchObject({ outcome: "failed", reason: "agent_error" });
  expect(ran).toEqual(["spent"]);
  expect(calls.every(call => call.unavailable.length === 0)).toBe(true);
  expect(record?.quotaRetry).toBeUndefined();
});

test.each(["exhausted", "same"] as const)("with no other allowed account (%s) the usage-limit failure stands after one run", async answer => {
  afterRefusal = answer;
  const { outcome, ran, record } = await ask(`rq_usage_none_${answer}`, WALL);
  expect(outcome).toMatchObject({ outcome: "failed", reason: "agent_error" });
  expect(ran).toEqual(["spent"]);
  expect(calls.at(-1)?.unavailable).toEqual(["spent"]);
  expect(record?.quotaRetry).toBeUndefined();
});

test("a second usage-limit refusal is not retried again", async () => {
  afterRefusal = "same";
  // The selection hands back another account once; it is refused as well.
  let handed = 0;
  const previous = accountManager.resolveHeadlessSpawn;
  accountManager.resolveHeadlessSpawn = ((...args: Parameters<typeof previous>) => {
    const unavailable = args[5] ?? [];
    if (unavailable.includes("spent") && handed++ === 0) {
      calls.push({ requested: args[1], project: args[3], unavailable: [...unavailable] });
      return { kind: "available", account: { ...spent, accountId: "second" } };
    }
    return previous(...args);
  }) as typeof previous;
  try {
    const { outcome, ran } = await ask("rq_usage_twice", WALL);
    expect(outcome).toMatchObject({ outcome: "failed", reason: "agent_error" });
    expect(ran).toEqual(["spent", "second"]);
    expect(handed).toBe(1);
  } finally { accountManager.resolveHeadlessSpawn = previous; }
});

test("an unbound first turn skips the routed account while its aged week remains spent", async () => {
  for (const id of ["spent", "roomy"]) {
    const { home } = createManagedCodexAccount(id, { id });
    fs.writeFileSync(path.join(home, "auth.json"), "{}");
    fs.copyFileSync(path.join(root, "homes", id, "models_cache.json"), path.join(home, "models_cache.json"));
  }
  const registry = agentRegistry();
  registry.setEngineRouting("codex", "spent");
  const now = Math.floor(Date.now() / 1_000);
  const capturedAt = now - 9 * 3600;
  const observedAt = new Date(capturedAt * 1_000).toISOString();
  registry.recordQuotaObservation({
    engine: "codex", accountId: "spent", authenticated: true, observedAt, authCheckedAt: observedAt,
    bootId: "relay-first-turn", provenance: { source: "live", reason: null, staleSince: null },
    limits: { session: null, weekly: { usedPercent: 100, resetsAt: now + 86_400 }, capturedAt, plan: "pro" },
  });
  const stub = accountManager.resolveHeadlessSpawn;
  accountManager.resolveHeadlessSpawn = original;
  try {
    const { outcome, ran, record } = await ask("rq_usage_first", WALL, null);
    expect(outcome?.outcome).toBe("answered");
    expect(ran).toEqual(["roomy"]);
    expect(record?.quotaRetry).toBeUndefined();
  } finally { accountManager.resolveHeadlessSpawn = stub; }
});
