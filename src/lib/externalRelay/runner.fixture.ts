import { afterAll, beforeEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";
import { runClaimedRequest as runClaimedRequestWithLeaseWorker } from "./runner";
import { externalRelayFile, type PairedRelay } from "./store";

export function setupRunner() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-runner-test-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  beforeEach(() => {
    fs.rmSync(path.join(root, "state/external-relay/switches.json"), { force: true });
    fs.rmSync(path.join(root, "state/external-relay/conversations.json"), { force: true });
    const requests = externalRelayFile("requests");
    fs.rmSync(requests, { force: true });
    fs.rmSync(`${requests}.lock`, { force: true });
  });
  const original = accountManager.resolveHeadlessSpawn;
  const home = path.join(root, "account");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "auth.json"), "{}");
  fs.writeFileSync(
    path.join(home, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "gpt-6-sol" }] }),
  );
  const account: AccountContext = {
    engine: "codex",
    accountId: "answer",
    kind: "managed",
    home,
    transcriptRoot: home,
    env: { ...process.env },
  };
  accountManager.resolveHeadlessSpawn = (() => ({
    kind: "available",
    account,
  })) as typeof original;
  afterAll(() => {
    accountManager.resolveHeadlessSpawn = original;
  });
  /** The service's requester is the trigger's author: a substituted requester also writes the trigger. */
  function stub(script: string) {
    const file = path.join(root, `stub-${crypto.randomUUID()}`);
    fs.writeFileSync(file, `#!/usr/bin/env bun\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"00000000-0000-0000-0000-000000000001"}));\nif(process.env.CODEX_HOME) await Bun.write(process.env.CODEX_HOME+"/sessions/rollout-fixture-00000000-0000-0000-0000-000000000001.jsonl", "fixture");\n${script}\n`);
    fs.chmodSync(file, 0o700);
    return file;
  }
  return { root, account, home, stub };
}

export function relay(api_base: string): PairedRelay {
  return {
    id: "relay_1",
    origin: api_base.replace(/\/v1$/, ""),
    api_base,
    name: "Test",
    description: "Test",
    credential: "x".repeat(43),
    owner: {
      namespace: "telegram",
      id: "101",
      display_name: "Owner",
      handle: null,
    },
    pairedAt: new Date().toISOString(),
    paused: false,
    limits: {
      max_response_bytes: 1048576,
      max_wait_s: 25,
      max_answer_chars: 4000,
    },
    targets: [
      {
        id: "target_1",
        name: "Target",
        answered_by: "install",
        fallback: "service",
        enabled: true,
        engine: "codex",
        model: "gpt-6-sol",
        effort: "low",
        project: null,
        concurrency: 1,
        hardCapMinutes: 1,
      },
    ],
  };
}

export type RunnerRuntime = NonNullable<Parameters<typeof runClaimedRequestWithLeaseWorker>[3]>;
export function runClaimedRequest(relayValue: PairedRelay, requestValue: unknown, onFreed?: () => void, runtime?: RunnerRuntime) {
  return runClaimedRequestWithLeaseWorker(relayValue, requestValue, onFreed, { ...runtime, leaseWorker: false });
}
