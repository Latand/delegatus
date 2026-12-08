import fs from "node:fs";
import { createHash } from "node:crypto";
import type { AgentRegistryEntry, RegistryConversation, SpawnReceipt } from "@/lib/agent/registry";
import { fileSignature } from "@/lib/agentState/transcript";
import { recordedAgentScope } from "@/lib/runtime/agentScope";
import { readPassAuthority, type CuratorPass } from "./store";

export function curatorHostCustody(pass: CuratorPass, receipt: SpawnReceipt,
  conversation: RegistryConversation | null, entry: AgentRegistryEntry | null) {
  const host = entry?.structuredHost;
  const process = host?.process;
  const generation = conversation?.generations.at(-1);
  if (!pass.admittedHost || receipt.clientAttemptId !== pass.id || pass.clientAttemptId !== pass.id
    || receipt.launchId !== pass.launchId || receipt.conversationId !== pass.conversationId
    || receipt.purpose !== "launch" || receipt.transport !== "structured" || receipt.agentRole !== "curator"
    || receipt.state !== "completed" || receipt.rejection || receipt.explicitProject !== pass.project
    || pass.transcriptPath && pass.transcriptPath !== receipt.artifactPath
    || !conversation || conversation.id !== pass.conversationId || conversation.supersededBy
    || conversation.projectOwnership?.project !== receipt.explicitProject || conversation.agentRole !== "curator" || !generation || generation.archivedAt
    || !entry || entry.structuredWriterRetired || entry.structuredHostOperationId !== receipt.launchId || !receipt.key
    || receipt.key.engine !== entry.key.engine || receipt.key.sessionId !== entry.key.sessionId
    || conversation.engine !== entry.key.engine || generation.id !== entry.key.sessionId
    || generation.path !== entry.artifactPath || receipt.artifactPath !== entry.artifactPath
    || !host || !process?.startIdentity || !process.bootEpoch || host.writerClaimEpoch !== entry.claimEpoch) return null;
  return [pass.id, receipt.launchId, conversation.id, entry.key.engine, generation.id, generation.path,
    entry.claimOwner, entry.claimEpoch, process.pid, process.startIdentity, process.bootEpoch, recordedAgentScope(host)];
}

export function curatorTranscriptSignature(path: string): string | null {
  try {
    const stat = fs.statSync(path, { bigint: true });
    return stat.isFile() ? fileSignature(stat) : null;
  } catch { return null; }
}

/** Bind the terminal revision to one launch, generation, writer and process. */
export function curatorHostStamp(custody: NonNullable<ReturnType<typeof curatorHostCustody>>, signature: string): string {
  return createHash("sha256").update(JSON.stringify([...custody, signature])).digest("hex");
}

/** A missing or unreadable pass withholds only its early release permission. */
export function settledCuratorHostStamp(receipt: SpawnReceipt, conversation: RegistryConversation | null,
  entry: AgentRegistryEntry): string | undefined {
  if (!receipt.clientAttemptId) return;
  try {
    const pass = readPassAuthority(receipt.clientAttemptId);
    if (pass?.state !== "succeeded" || pass.failure || !pass.settledHostStamp) return;
    const custody = curatorHostCustody(pass, receipt, conversation, entry);
    const signature = curatorTranscriptSignature(entry.artifactPath);
    if (custody && signature && pass.settledHostStamp === curatorHostStamp(custody, signature)) return pass.settledHostStamp;
  } catch { /* The ordinary retirement policy still evaluates the host. */ }
}
