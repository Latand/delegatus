import type { AgentRegistry } from "@/lib/agent/registry";

/**
 * A fresh live reading that confirms an account has no room left. A message
 * moves a conversation by itself only off such an account, so a suite about
 * what happens during that move states it with this.
 */
export function recordFullAccount(registry: AgentRegistry, engine: "claude" | "codex", accountId: string): void {
  const now = Date.now();
  const at = new Date(now).toISOString();
  registry.recordQuotaEvaluation({
    engine,
    observations: [{
      engine,
      accountId,
      authenticated: true,
      authCheckedAt: at,
      limits: {
        session: { usedPercent: 100, resetsAt: Math.floor(now / 1_000) + 3_600 },
        weekly: null,
        plan: "max",
        capturedAt: Math.floor(now / 1_000),
      },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt: at,
      bootId: "boot-full-account",
    }],
    signature: null,
    bootId: "boot-full-account",
    now: at,
    minimumGapMs: 60_000,
  });
}
