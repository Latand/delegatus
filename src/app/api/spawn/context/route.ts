import fs from "node:fs/promises";
import os from "node:os";
import type { NextRequest } from "next/server";
import { validExplicitProject } from "@/lib/accounts/migration/contracts";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { prepareAgentRegistry } from "@/lib/agent/registry";
import { admittedSpawnCwd } from "@/lib/agent/spawnCommand";
import { contextForStart, type StartContext } from "@/lib/agent/startContext";
import { operatorMemoryEnabled } from "@/lib/memory/operatorMemory";
import { citedRuleForOperator, learnedRulesSnapshot } from "@/lib/memory/roleStore";
import { roleMemoryEnabled } from "@/lib/memory/settings";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { projectForCwd } from "@/lib/scanner/describe";
import { waitForStateLock } from "@/lib/state/lockWait";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const reply = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });

function contents(engine: string, context: StartContext, engineMemory: boolean,
  rules: { id: string; text: string | null }[], exact: boolean) {
  const count = context.rules.length + rules.length;
  return { engine, startContext: context, engineMemory, accountInstructions: !context.clean,
    repositoryInstructions: !context.clean || context.repository, delegatusTools: true, rules,
    ...(exact ? { count } : { ceiling: count }) };
}

/** A read via POST keeps drafts out of URLs. Never return the profile,
 * account, file paths, hashes or membership data to the browser. */
export async function POST(request: NextRequest) {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const allowed = () => directOperatorActivityAuthority(request).ok && requestWorkspaceScope(request)?.owner !== false;
  const denied = () => reply({ error: "Role memory requires owner access" }, 403);
  if (!allowed()) return denied();
  const invalid = () => reply({ error: "Invalid start context request" }, 400);
  const input = await request.json().catch(() => null);
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid();
  const { engine, cwd, launchId } = input;
  try {
    if (launchId !== undefined) {
      if (Object.keys(input).length !== 1 || typeof launchId !== "string"
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(launchId)) return invalid();
      const registry = await prepareAgentRegistry(request.signal);
      const response = await waitForStateLock("spawn.context-receipt", () => {
        const receipt = registry.spawnReceipt(launchId);
        const context = receipt?.launchProfile.startContext;
        if (!receipt || !context) return reply({ error: "Unknown launch" }, 404);
        if (receipt.state === "failed" || receipt.state === "conflicted") return reply({ error: "Launch failed" }, 409);
        if (receipt.state !== "completed") return reply({ pending: true }, 202);
        if (!receipt.contextDelivery) return reply({ error: "Delivery record unavailable" }, 503);
        const { rules, engineMemory } = receipt.contextDelivery;
        return reply(contents(receipt.engine, context, engineMemory, rules.map(({ id, hash }) =>
          ({ id, text: citedRuleForOperator(id, hash)?.text ?? null })), true));
      }, { signal: request.signal });
      return allowed() ? response : denied();
    }
    if (Object.keys(input).some(key => !["cwd", "engine", "project", "startContext"].includes(key))
      || !["codex", "claude", "antigravity", "copilot"].includes(engine)
      || typeof cwd !== "string" || !cwd.trim() || cwd.length > 4096 || cwd.includes("\0")) return invalid();
    let context;
    try { context = contextForStart(input); }
    catch (error) { return reply({ error: (error as Error).message }, 400); }
    if (!context) return invalid();
    const directory = admittedSpawnCwd(cwd.trim());
    const real = await fs.realpath(directory).catch(() => null);
    if (!real || !(await fs.stat(real)).isDirectory() || (context.repository && real === await fs.realpath(os.homedir()))) return invalid();
    const project = input.project == null ? projectForCwd(directory) : validExplicitProject(input.project);
    if (!project || isLegatusProject(project)) return invalid();
    const preview = await waitForStateLock("spawn.context-preview", () => {
      const automatic = operatorMemoryEnabled();
      const role = context.role;
      const snapshot = roleMemoryEnabled() && (role || (!context.clean && automatic && engine !== "copilot"))
        ? learnedRulesSnapshot(project, role, Infinity, role ? undefined : "operator", !!role) : undefined;
      const rules = snapshot?.candidates.flatMap(scope => scope.rules.map(rule => ({ id: rule.id, text: rule.rule }))) ?? [];
      return contents(engine, context, !context.clean && !automatic, rules, false);
    }, { signal: request.signal });
    return allowed() ? reply(preview) : denied();
  } catch { return reply({ error: "Start context unavailable" }, 503); }
}
