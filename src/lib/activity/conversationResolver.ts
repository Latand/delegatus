import { readOnlyConversationLookupFromSnapshot, type RegistryFile } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { conversationAgentRole } from "@/lib/agent/spawnAdmission";
import { UNRESOLVED_PROJECT } from "@/lib/projects/identity";
import path from "node:path";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import { claudeMessageProvenance } from "@/lib/runtime/claudeMessageProvenance";
import { submissionIdentities } from "@/lib/runtime/submissionIdentity";
import { deliveryDedupToken, NATIVE_QUEUE_DELIVERY_KEY } from "@/lib/runtime/deliveryDedup";
import { resolveProjectAttribution } from "@/lib/session/projectResolution";
import { existingTeamStore } from "@/lib/team/store";

import type { TranscriptContext, UserRecord } from "./humanInput";
import { NO_ROLE } from "./method";
import type { ConversationResolution, TranscriptFacts } from "./transcriptExport";
import { launchMemberResolver, usageAttribution } from "./tokenAttribution";

/**
 * A transcript's conversation context on this host, shared by the exporter
 * and the continuous ingest: the registry's launch record and project
 * ownership, otherwise the conversation's cwd through the scanner's project
 * rules (a worktree groups under its parent repository), and the host's
 * delivery provenance for who sent a delivered message. A null snapshot is a
 * host whose registry is unreadable or skipped: only the cwd decides the
 * project and no conversation is registered.
 */
export function conversationResolver(
  registrySource: RegistryFile | null | ((facts: TranscriptFacts) => RegistryFile | null),
  provenanceRegistrySnapshot?: () => RegistryFile,
): (facts: TranscriptFacts) => ConversationResolution {
  const fixedLookup = typeof registrySource !== "function" && registrySource
    ? readOnlyConversationLookupFromSnapshot(registrySource) : null;
  const memberOf = launchMemberResolver();
  return (facts) => {
    const snapshot = typeof registrySource === "function" ? registrySource(facts) : registrySource;
    const lookup = typeof registrySource === "function" && snapshot ? readOnlyConversationLookupFromSnapshot(snapshot) : fixedLookup;
    const provenanceSnapshot = provenanceRegistrySnapshot ?? (typeof registrySource === "function"
      ? () => { const current = registrySource(facts); if (!current) throw new Error("activity custody is unavailable"); return current; }
      : undefined);
    let mode: "solo" | "team" = "team";
    try {
      const store = existingTeamStore();
      mode = store?.members().length ? "team" : "solo";
    } catch { /* An unreadable team store cannot name a person. */ }
    const conversation = lookup?.conversationForPath(facts.path) ?? null;
    const generation = conversation?.generations.at(-1);
    let project: string | null = null;
    try {
      project = resolveProjectAttribution({
        projectOwnership: conversation?.projectOwnership,
        cwd: facts.cwd ?? generation?.launchProfile.cwd ?? undefined,
        launchProfileProject: generation?.launchProfile.project,
      }).project;
    } catch {
      project = null;
    }
    if (project === UNRESOLVED_PROJECT) project = null;
    if (!conversation || !snapshot) return { project, launch: null, registered: false, mode,
      usageAttribution: usageAttribution(facts, null, mode === "solo" ? "operator" : "unattributed") };
    const memberships = (snapshot.memberships[conversation.id] ?? []).filter((membership) => membership.kind === "pipeline");
    const pipeline = memberships.length > 0;
    const stage = [...memberships].sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    const delegated = Boolean(snapshot.lineageEdges[conversation.id]) || (conversation.delegationDepth ?? 0) >= 1;
    let claude: ReturnType<typeof claudeMessageProvenance> | null = null;
    let codex: Record<string, string> | null = null;
    let queuedAuthors: Map<string, string> | null = null;
    const requestIdentity = (submission: string | undefined): string | undefined => {
      if (!submission?.startsWith("spawn_")) return submission;
      const receipt = snapshot.receipts[submission.slice("spawn_".length)];
      return receipt?.conversationId === conversation.id && receipt.clientAttemptId
        ? `spawn:${receipt.clientAttemptId}` : submission;
    };
    const authorFor = (submission: string | undefined, deliveryKey: string | null): string | undefined => {
      if (mode !== "team") return undefined;
      try {
        const store = existingTeamStore();
        if (!store) return undefined;
        const author = submission ? store.messageAuthors([submission]).get(submission) : undefined;
        if (author?.conversationId?.startsWith("conversation_")
          && lookup?.canonicalConversationId(author.conversationId as ViewerConversationId) === conversation.id) return author.memberId;
        if (!deliveryKey) return undefined;
        queuedAuthors ??= new Map(store.messageAuthorsForConversation(conversation.id)
          .filter((row) => NATIVE_QUEUE_DELIVERY_KEY.test(row.clientMessageId))
          .map((row) => [deliveryDedupToken(row.clientMessageId), row.memberId]));
        return queuedAuthors.get(deliveryKey);
      } catch { return undefined; }
    };
    const deliveryOrigin: TranscriptContext["deliveryOrigin"] = (rec: UserRecord) => {
      try {
        if (rec.engine === "claude") {
          claude ??= claudeMessageProvenance(facts.path,
            provenanceSnapshot ? { registrySnapshot: provenanceSnapshot } : {});
          const found = rec.messageId ? claude[rec.messageId] : undefined;
          if (!found) return null;
          const memberId = authorFor(found.submissionId, null);
          return { origin: found.origin, ...(found.submissionId ? { idempotencyKey: requestIdentity(found.submissionId) } : {}),
            ...(memberId ? { memberId } : {}) };
        }
        if (!rec.markerOrigin) return null;
        codex ??= submissionIdentities(facts.path,
          provenanceSnapshot ? { registrySnapshot: provenanceSnapshot } : {});
        const submission = rec.deliveryKey ? codex[rec.deliveryKey] : undefined;
        const memberId = authorFor(submission, rec.deliveryKey);
        return { origin: rec.markerOrigin, ...(submission ? { idempotencyKey: requestIdentity(submission) } : {}), ...(memberId ? { memberId } : {}) };
      } catch {
        return null;
      }
    };
    return {
      project,
      launch: pipeline ? "pipeline" : delegated ? "agent" : "operator",
      registered: true,
      mode,
      conversation: conversation.id,
      usageAttribution: usageAttribution(facts, conversation, memberOf(conversation.id, snapshot, mode)),
      deliveryOrigin,
      ...(facts.engine === "claude" && { async prepareDeliveryOrigin() {
        if (claude || !facts.path.endsWith(".jsonl")) return;
        const states = await new FileClaudeDeliveryLedger().loadDurable(path.basename(facts.path, ".jsonl"));
        claude = claudeMessageProvenance(facts.path, {
          ledger: { load: () => states }, registrySnapshot: provenanceSnapshot,
        });
      } }),
      agent: {
        role: conversationAgentRole(snapshot, conversation.id) ?? NO_ROLE,
        pipelineId: stage?.containerId ?? null,
        stageId: stage?.stageId ?? null,
      },
    };
  };
}
