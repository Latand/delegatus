import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NextRequest } from "next/server";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { ensureOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { agentRegistry, type SpawnReceipt } from "@/lib/agent/registry";
import { projectDirectoryFallbacks } from "@/lib/scanner/projectDirectories";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { validUpdateId, viewerOwnProjects, type DeployerGrantApproval } from "@/lib/orchestrator/deployerGrant";

import { updateFailureDetail } from "./steps";
import type { Snapshot, UpdateAgentView } from "./types";

interface LaunchContext { cwd: string; project: string }
interface AgentRecord extends LaunchContext {
  updateId: string;
  generation: number;
  clientAttemptId: string;
  target: string;
  title: string;
  instructions: string;
}

type AgentReceipt = Pick<SpawnReceipt, "state" | "hostExit" | "conversationId" | "deployGrant">;
export interface UpdateAgentPorts {
  receipt(clientAttemptId: string): AgentReceipt | null;
  hostState?(clientAttemptId: string): "live" | "dead" | "unknown";
  directory(): LaunchContext | null;
  spawn(record: AgentRecord, grant: DeployerGrantApproval | null): Promise<void>;
}

export type UpdateAgentResult =
  | { ok: true; state: "launched" | "live"; conversationId: string }
  | { ok: false; status: 409; code: "stale-update" | "agent-unavailable"; error: string };

export function failedUpdateId(snapshot: Snapshot): string | null {
  if (snapshot.busy || snapshot.update.state !== "failed" || !["managed", "checkout"].includes(snapshot.mode)) return null;
  const id = snapshot.update.deploymentId ?? snapshot.update.attemptId;
  return validUpdateId(id) ? id : null;
}

function clientAttemptId(updateId: string, generation: number): string {
  return `update-agent-${updateId}-${generation}`;
}

function readRecord(file: string): AgentRecord | null {
  try {
    const row = JSON.parse(readFileSync(file, "utf8")) as AgentRecord;
    if (!row || !validUpdateId(row.updateId) || !Number.isSafeInteger(row.generation) || row.generation < 1
      || row.clientAttemptId !== clientAttemptId(row.updateId, row.generation) || !/^[a-f0-9]{40}$/.test(row.target)
      || ![row.project, row.cwd, row.title, row.instructions].every(value => typeof value === "string" && value.length > 0)) {
      throw new Error("The saved update agent launch is unreadable");
    }
    return row;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function liveConversation(record: AgentRecord, receipt: AgentReceipt | null, hostState: "live" | "dead" | "unknown" = "unknown"): string | null {
  // `completed` settles spawn setup, not the structured host. A healthy host
  // continues the conversation after this receipt transition. Unknown host
  // state stays fenced to prevent a second launch while exit evidence settles.
  if (!receipt || receipt.state === "failed" || receipt.state === "conflicted" || receipt.hostExit) return null;
  if (receipt.state === "completed" && hostState === "dead") return null;
  const grant = receipt.deployGrant;
  return !grant || grant.grantedBy.kind === "update-panel" && grant.grantedBy.updateId === record.updateId
    && grant.revision === record.target && grant.project === record.project ? receipt.conversationId : null;
}

export function updateAgentView(directory: string, snapshot: Snapshot, ports: UpdateAgentPorts): UpdateAgentView | undefined {
  const updateId = failedUpdateId(snapshot);
  if (!updateId) return undefined;
  const record = readRecord(join(directory, "agent-fallback.json"));
  // One live recovery agent owns the panel across successor deployment
  // failures too; changing the displayed failure must not hide or replace it.
  const conversationId = record ? liveConversation(record, ports.receipt(record.clientAttemptId), ports.hostState?.(record.clientAttemptId)) : null;
  return conversationId ? { updateId, live: true, conversationId } : { updateId, live: false };
}

function launchRecord(context: LaunchContext, updateId: string, generation: number, target: string, snapshot: Snapshot, lang: "en" | "uk"): AgentRecord {
  const failed = snapshot.update.steps.find(step => step.state === "failed");
  const reason = failed?.failure ? updateFailureDetail(snapshot.update) : failed?.tail.at(-1) ?? updateFailureDetail(snapshot.update);
  const duration = failed?.durationMs == null ? "an unknown duration" : `${failed.durationMs} ms`;
  const checkedAt = snapshot.mode === "managed" ? snapshot.check.at ?? snapshot.meta.serverTime : snapshot.meta.serverTime;
  const evidence = snapshot.mode === "managed"
    ? snapshot.managedUpdate?.state === "ready" && snapshot.managedUpdate.target?.sha === target
      ? "newest main revision with required CI green and verified artifact evidence"
      : "the failed deployment target; verify current main ancestry, required CI and artifact evidence before requesting approval to change the running install"
    : "the failed checkout revision with exact-deploy CI green";
  return {
    ...context, updateId, generation, target, clientAttemptId: clientAttemptId(updateId, generation),
    title: lang === "uk" ? "Відновити оновлення Delegatus" : "Recover the Delegatus update",
    instructions: [
      'The operator pressed "Let an agent update" after an update of this Delegatus failed.',
      `Failed update: ${updateId} (${snapshot.mode}), target ${snapshot.update.target}, stopped at ${failed?.name ?? "an unknown step"} after ${duration}: ${JSON.stringify(reason.slice(0, 4000))}; rollback: ${snapshot.update.rolledBack ? "done" : "none"}.`,
      `Serving: web ${snapshot.serving.web?.sha || "unknown"}, host ${snapshot.serving.runtimeHost?.sha || "unknown"}.`,
      `Target: ${target}, ${evidence}${snapshot.managedUpdate?.state === "ready" ? ` at ${checkedAt}` : ""}. Keep investigation read-only until the target is verified.`,
      "1. Investigate read-only: deployment_status for the failed update where available and recent deployments, candidate log, health evidence, lifecycle_events. Explain the cause.",
      "2. Before each step that changes the running Delegatus (deployment, restart, rollback, installed files), state it and its effect, call request_attention and stop until the operator approves it here. One approval, one step.",
      '3. Deploy with deploy_exact_sha and poll deployment_status to a terminal phase (AGENTS.md, "Host deploy command and team authentication").',
      "4. Never edit, commit, push or merge. If the target cannot ship unchanged, stop.",
      `Write to the operator in ${lang}. End with the final serving revisions.`,
    ].join("\n"),
  };
}

export async function launchUpdateAgent(
  directory: string, updateId: string, target: string, snapshot: Snapshot, lang: "en" | "uk", ports: UpdateAgentPorts,
  current: () => Promise<boolean>, grantTarget: string | null = target,
): Promise<UpdateAgentResult> {
  const file = join(directory, "agent-fallback.json");
  const unavailable = (error: string): UpdateAgentResult => ({ ok: false, status: 409, code: "agent-unavailable", error });
  try {
    return await withFileTransactionAsync(file, "Update agent launch is busy", async (): Promise<UpdateAgentResult> => {
      if (!await current()) return { ok: false, status: 409, code: "stale-update", error: "The failed update changed. Refresh the Update panel." };
      const previous = readRecord(file);
      const previousReceipt = previous ? ports.receipt(previous.clientAttemptId) : null;
      const previousLive = previous && liveConversation(previous, previousReceipt, ports.hostState?.(previous.clientAttemptId));
      if (previousLive) return { ok: true, state: "live", conversationId: previousLive };
      const matching = previous?.updateId === updateId ? previous : null;
      const receipt = matching ? ports.receipt(matching.clientAttemptId) : null;
      const live = matching && liveConversation(matching, receipt, ports.hostState?.(matching.clientAttemptId));
      if (live) return { ok: true, state: "live", conversationId: live };

      const context = ports.directory();
      if (!context) return unavailable(lang === "uk"
        ? "Не знайдено локальної теки Delegatus для агента оновлення."
        : "No local Delegatus checkout is available for the update agent.");
      const generation = matching ? matching.generation + Number(receipt !== null) : 1;
      const record = matching && !receipt && matching.target === target && matching.project === context.project && matching.cwd === context.cwd
        ? matching : launchRecord(context, updateId, generation, target, snapshot, lang);
      if (record !== matching) writeJsonDurably(file, record);

      await ports.spawn(record, grantTarget === target
        ? { project: record.project, revision: record.target, grantedBy: { kind: "update-panel", updateId } }
        : null);
      const conversationId = liveConversation(record, ports.receipt(record.clientAttemptId), ports.hostState?.(record.clientAttemptId));
      return conversationId ? { ok: true, state: "launched", conversationId }
        : unavailable("The update agent launch has no live receipt. Check the launch and try again.");
    }, { waitMs: 5_000 });
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}

export const productionUpdateAgentPorts: UpdateAgentPorts = {
  directory() {
    const projects = viewerOwnProjects();
    const directories = projectDirectoryFallbacks(projects);
    const project = projects.find(key => directories[key]);
    return project ? { project, cwd: directories[project]! } : null;
  },
  receipt: id => agentRegistry().spawnReceiptForClientAttempt(id),
  hostState: id => agentRegistry().spawnHostStateForClientAttempt(id),
  async spawn(record, grant) {
    const { executeSpawnRequest, productionSpawnCommandDependencies } = await import("@/lib/agent/spawnCommand");
    const request = new NextRequest("http://127.0.0.1/api/spawn", {
      method: "POST",
      headers: { host: "127.0.0.1", ...internalServiceHeaders("orchestrator"), [VIEWER_SPAWN_CAPABILITY_HEADER]: ensureOperatorSpawnCapability() },
      body: JSON.stringify({
        role: "deployer", roleParams: { sha: record.target, mode: "deploy" }, confirm: "deploy",
        clientAttemptId: record.clientAttemptId, project: record.project, cwd: record.cwd, title: record.title, prompt: record.instructions,
      }),
    });
    const response = await executeSpawnRequest(request, {
      ...productionSpawnCommandDependencies,
      ...(grant ? { deployerGrant: () => grant } : {}),
    });
    if (!response.ok) {
      const result = await response.json() as { error?: string };
      throw new Error(result.error || "The update agent launch was refused");
    }
  },
};
