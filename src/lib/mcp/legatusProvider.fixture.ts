import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { sandbox } from "./legatusAuthority.fixture";

/*
 * A provider that holds an account's limit resets and logs every request to
 * spend one in the sandbox, so a restarted process meets the same account.
 */

const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
const { CodexAppServerClient } = await import("@/lib/accounts/codexAppServer");
const { ManagedCodexRuntime, setManagedCodexRuntimeForTests } = await import("@/lib/accounts/codexRuntime");

const RESET_AT = Math.floor(Date.now() / 1000) + 5 * 86_400;
/** What becomes of the answer to a request that was sent. */
export type Loss = "nothing" | "malformed" | "never comes" | "the reading after it" | "the process";
export interface ProviderScript { held: number; loss?: Loss; /** Whether the request it answered badly spent anything. */ spends?: boolean; exit?: number }

export const providerLog = (name: string) => path.join(sandbox, `provider-${name}`);
export const consumed = (name: string): string[] => fs.existsSync(providerLog(name)) ? fs.readFileSync(providerLog(name), "utf8").trim().split("\n") : [];

class Provider extends EventEmitter {
  readonly stdin = { write: (line: string) => { this.answer(JSON.parse(line)); return true; }, end: () => undefined };
  readonly stdout = { on: (_event: string, listener: (chunk: string) => void) => this.on("stdout", listener) };
  readonly stderr = { on: () => this };
  constructor(private readonly name: string, private readonly script: ProviderScript) { super(); }
  kill(): boolean { return true; }
  private answer({ id, method, params }: { id?: number; method?: string; params?: { idempotencyKey?: string } }): void {
    if (id === undefined) return;
    const { held, loss = "nothing", spends = true, exit = 1 } = this.script;
    const asked = consumed(this.name).length, left = Math.max(0, held - (spends ? asked : 0));
    let result: unknown = {};
    if (method === "account/read") result = { account: { type: "chatgpt", planType: "pro" }, requiresOpenaiAuth: false };
    if (method === "account/rateLimits/read") {
      if (loss === "the reading after it" && asked) { this.emit("stdout", `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "limits are unavailable" } })}\n`); return; }
      result = { rateLimits: { primary: { usedPercent: left < held ? 0 : 100, windowDurationMins: 10_080, resetsAt: RESET_AT }, secondary: null, planType: "pro" },
        rateLimitResetCredits: { availableCount: left, credits: Array.from({ length: left }, (_, n) =>
          ({ id: `credit-${n}`, resetType: "codexRateLimits", status: "available", grantedAt: RESET_AT - 10 * 86_400, expiresAt: RESET_AT, title: "Reset", description: null })) } };
    }
    if (method === "account/rateLimitResetCredit/consume") {
      fs.appendFileSync(providerLog(this.name), `${params!.idempotencyKey!}\n`);
      if (loss === "the process") process.exit(exit);
      if (loss === "never comes") return;
      result = { outcome: loss === "malformed" ? 7 : "reset" };
    }
    this.emit("stdout", `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }
}

/** Puts the provider behind the runtime. A second call is a restarted runtime before the same account. */
export function provider(name: string, script: ProviderScript): void {
  setManagedCodexRuntimeForTests(new ManagedCodexRuntime({ startClient: async home =>
    CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", requestTimeoutMs: 1_000, home, spawn: () => new Provider(name, script) as never }) }));
}

export function providerAccount(label: string): string {
  const created = createManagedCodexAccount(label);
  fs.writeFileSync(path.join(created.home, "auth.json"), "{}", { mode: 0o600 });
  return created.id;
}
