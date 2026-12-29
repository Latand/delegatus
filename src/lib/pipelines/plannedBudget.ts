import fs from "node:fs";
import path from "node:path";
import { supportsPublicationFeature } from "@/lib/git/publicationCheckReceipt";
import type { ExecPort } from "@/lib/workflows/provision";

const PLAN_BUDGET_TIMEOUT_MS = 120_000;

/** What the branch's own gate plan needs, asked of the gate in a child
 * process, so planning never runs inside the Viewer. A checkout whose gate
 * predates the question is planned by the Viewer's gate. Null leaves the
 * budget to the changed paths: an estimate never refuses a publication. */
export async function plannedPublicationBudget(worktree: string, exec: ExecPort, runtime: string,
  env: Partial<NodeJS.ProcessEnv>): Promise<{ requiredMs: number; overCap?: string } | null> {
  const gate = [worktree, path.resolve(process.cwd())].find(root => fs.existsSync(path.join(root, "scripts/local-gate.ts"))
    && supportsPublicationFeature(root, "publicationPlanBudget"));
  if (!gate || !fs.existsSync(path.join(worktree, "scripts/local-gate.ts"))) return null;
  const entry = gate === worktree ? "scripts/local-gate.ts" : path.join(gate, "scripts/local-gate.ts");
  const planned = await exec(runtime, [entry, "push-budget"], worktree, env, { timeoutMs: PLAN_BUDGET_TIMEOUT_MS });
  if (planned.code !== 0) return null;
  try {
    const { requiredMs, overCap } = JSON.parse(planned.stdout.trim().split("\n").at(-1)!) as { requiredMs?: unknown; overCap?: unknown };
    if (typeof requiredMs !== "number" || !Number.isFinite(requiredMs) || requiredMs < 0) return null;
    return { requiredMs, ...(typeof overCap === "string" ? { overCap: overCap.slice(0, 400) } : {}) };
  } catch { return null; }
}
