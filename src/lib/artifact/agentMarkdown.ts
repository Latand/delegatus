import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { agentRegistry } from "@/lib/agent/registry";
import { stateDir } from "@/lib/configDir";
import { findEvidenceAgentLaunch } from "@/lib/runtime/temporaryDataStore";
import { hiddenPathAllowed, inFencedStore, realAllowedRoots, type AllowedRoots } from "./localFile";

/** The managed namespace allocated by structuredSpawn. The spelling grants
 * nothing until the resolved path and producer receipt agree. */
export function agentMarkdownHash(candidate: string, roots: AllowedRoots): string | null {
  const state = path.resolve(stateDir());
  if (!roots.evidenceReports.includes(path.join(state, "evidence")) || !/\.(?:md|markdown)$/i.test(candidate)) return null;
  const [evidence, agents, hash, file] = path.relative(state, candidate).split(path.sep);
  if (evidence !== "evidence" || agents !== "agents" || !hash || !/^[a-f0-9]{32}$/.test(hash) || !file) return null;
  return inFencedStore(candidate, roots.fenced) || !hiddenPathAllowed(candidate, { ...roots, projects: [] }, [], "agent-markdown")
    ? null : hash;
}

export async function agentMarkdownProject(requested: string, real: string, hash: string): Promise<string | null> {
  try {
    // The state directory can have a legacy alias. Beneath it the report
    // must keep its exact path, including the producer directory.
    const state = path.resolve(stateDir());
    const canonicalState = await fs.realpath(state);
    if (path.join(canonicalState, path.relative(state, requested)) !== real) return null;
    const roots = await realAllowedRoots();
    if (!roots.evidenceReports.includes(path.join(canonicalState, "evidence")) || inFencedStore(real, roots.fenced)
      || !hiddenPathAllowed(real, { ...roots, projects: [] }, [], "agent-markdown")) return null;
    return agentEvidenceProject(hash);
  } catch {
    return null;
  }
}

export function agentEvidenceProject(hash: string): string | null {
  try {
    const launchId = findEvidenceAgentLaunch(hash);
    if (!launchId || createHash("sha256").update(launchId).digest("hex").slice(0, 32) !== hash) return null;
    const registry = agentRegistry();
    const receipt = registry.spawnReceipt(launchId);
    if (!receipt || receipt.launchId !== launchId) return null;
    const conversation = registry.conversation(receipt.conversationId, { skipColdKeyInitialization: true });
    const project = conversationProjectKey(conversation?.projectOwnership, receipt.launchProfile);
    return project && project !== "project_unresolved" ? project : null;
  } catch {
    // Missing, ambiguous or unavailable provenance confers no access.
    return null;
  }
}
