import { constants } from "node:os";
import { identityAlive, receiptIsLive, receiptProcessEvidence, type LivenessProbe } from "@/lib/agent/accountLiveness";
import { conversationIdsResolvingTo, resolveConversationAlias, type RegistryFile } from "@/lib/agent/registry";
import { registryConversationsForPath, registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import type { AgentLivenessRecord } from "@/lib/lifecycle/liveness";
import { registryHostEvidence } from "@/lib/lifecycle/owners";
import { readHostExit } from "@/lib/runtime/hostExit";
import type { BoardTask } from "@/lib/tasks/types";

export interface ClosureEvidence { liveAgent?: string; unresolved?: string; note?: string }

/** Recheck ownership synchronously in the task mutation, after all transcript reads. */
export function assignmentClosure(
  assignment: BoardTask["assignments"][number], row: AgentLivenessRecord | undefined,
  registry: RegistryFile, probe: LivenessProbe, allowExit: boolean,
): ClosureEvidence {
  const label = assignment.conversationId || assignment.path || assignment.launchId || "unidentified assignment";
  const unresolved = (reason: string) => ({ unresolved: `${label} (${reason})` });
  if (!assignment.conversationId && !assignment.path) return unresolved("missing assignment identity");
  if (!row) return unresolved("missing liveness record");
  const live = { liveAgent: label };
  if (row.host.state === "alive") return live;
  const canonical = (id: string) => resolveConversationAlias(registry, id as `conversation_${string}`);
  const id = row.conversationId && canonical(row.conversationId);
  if (assignment.conversationId && canonical(assignment.conversationId) !== id) return unresolved("conversation mismatch");
  const conversation = id ? registry.conversations[id] : undefined;
  const paths = new Set([row.transcriptPath, ...(conversation?.generations.map(g => g.path) ?? []),
    ...(conversation?.continuityPaths ?? [])]);
  if (assignment.path && !paths.has(assignment.path)) return unresolved("assignment path mismatch");
  const entries = row.transcriptPath ? registryRowsMatching(registry, "entries", "artifactPath", [...paths]) : [];
  const hosts = entries.map(entry => registryHostEvidence(entry, probe));
  if (hosts.some(host => host.state === "alive") || entries.some(entry => identityAlive(entry.paneAgent, probe)
    || entry.pendingHostExits?.some(pending => identityAlive(pending.process, probe)))) return live;
  const receipts = [
    ...registryRowsMatching(registry, "receipts", "conversationId", id ? conversationIdsResolvingTo(registry, id) : []),
    ...registryRowsMatching(registry, "receipts", "artifactPath", [...paths].filter(Boolean)),
  ];
  const custody = receipts.map(receipt => receiptProcessEvidence(receipt, probe));
  if (custody.some(owner => owner?.state === "alive")) return live;
  if (row.evidenceSource !== "transcript") return unresolved(`transcript evidence ${row.evidenceSource ?? "missing"}`);
  if (row.lifecycle === "gone" && row.turnState === "idle") return {};
  if (!allowExit || row.host.state !== "gone" || row.turnState !== "busy"
    || !(row.verified === true && row.lifecycle === "stalled" && row.reason === "host_gone_turn_open"
      || row.verified === false && row.lifecycle === "gone" && row.reason === "host_gone_turn_unverified")) {
    return unresolved(`${row.reason}, host ${row.host.state}, turn ${row.turnState}`);
  }

  const evidence = row.hostExit;
  if (evidence?.unavailable) return unresolved(evidence.unavailable);
  if (!evidence?.exit) return unresolved(evidence?.stop ? "stop recorded without exit" : "missing host exit");
  const { process, exit } = evidence;
  const owners = registryConversationsForPath(registry, row.transcriptPath);
  const launch = assignment.launchId ? registry.receipts[assignment.launchId] : undefined;
  if (launch && canonical(launch.conversationId) !== id) return unresolved("launch owner mismatch");
  const current = entries.filter(entry => entry.artifactPath === row.transcriptPath);
  if (!conversation || conversation.generations.at(-1)?.path !== row.transcriptPath
    || owners.length !== 1 || owners[0].id !== id || current.length !== 1
    || hosts.some(host => host.state === "unknown") || custody.includes(null)
    || receipts.some(receipt => receiptIsLive(registry, receipt, probe) || canonical(receipt.conversationId) !== id)
    || entries.some(entry => entry.pendingAction || entry.status === "starting" || entry.status === "handoff")
    || row.host.kind === "headless") return unresolved("ambiguous host ownership");
  const entry = current[0];
  const identities = [entry.hostExitProcess, entry.structuredHost?.exitProcess, entry.structuredHost?.process,
    ...(entry.structuredTerminationSurvivors ?? [])].filter(identity => identity != null);
  if (!process?.startIdentity || !Number.isSafeInteger(process.pid) || process.pid <= 0
    || row.host.pid !== null && row.host.pid !== process.pid || !identities.length
    || identities.some(identity => identity.pid !== process.pid || identity.startIdentity !== process.startIdentity
      || (identity.bootEpoch ?? null) !== (process.bootEpoch ?? null))) return unresolved("host exit process mismatch");
  if (identityAlive(process, probe)) return live;
  const fresh = readHostExit(process);
  if (!fresh?.exit || fresh.unavailable || fresh.exit.at !== exit.at || fresh.exit.signal !== exit.signal
    || fresh.exit.code !== exit.code) return unresolved("host exit changed or unavailable");
  const { at, signal, code } = exit;
  const time = Date.parse(at);
  if (typeof at !== "string" || !Number.isFinite(time) || new Date(time).toISOString() !== at || time > probe.now()
    || !(code === null && typeof signal === "string" && (Object.hasOwn(constants.signals, signal) || /^(?:[1-9]|[1-5]\d|6[0-4])$/.test(signal))
      || signal === null && Number.isSafeInteger(code) && code !== null && code >= 0)) return unresolved("invalid or unknown host exit");
  if (row.lastRecordAt && Date.parse(row.lastRecordAt) > time) return unresolved("transcript advanced after host exit");
  return { note: `${id} host exited at ${at} (${signal ?? `code ${code}`}). Last turn ${row.verified ? "open" : "unverified"} (busy). Exit alone does not establish product completion.` };
}
