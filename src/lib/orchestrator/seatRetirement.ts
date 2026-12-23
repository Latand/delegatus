import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { sessionKeyFromTranscript } from "@/lib/agent/sessionKey";
import { retiredSeatDirectory, type RetiredSeatRecord } from "@/lib/agent/processCleanupPolicy";
import type { AgentRegistry } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { readRuntimeSession, type RuntimeHostClient } from "@/lib/runtime/client";
import type { StructuredMessageRequest, StructuredMessageResult } from "@/lib/runtime/structuredMessageDelivery";
import { delegatusMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import { reportHeaderName } from "@/lib/projects/settings";
import { seatRetirementNoticeId } from "./seatDeliveryKeys";
import { seatRetirement, seatRetirementMessage } from "./seatExecution";
import { activeOrchestratorSeats, orchestratorSeatSlotFor, type OrchestratorRevocation } from "./seats";

/* What a replaced orchestrator meets outside the MCP server.
 *
 * Its shell runs under a hook that starts in the agent's own process tree, so
 * the fact travels as a file: one record per native session of a retired seat,
 * written here and read by the hook (`@/lib/agent/processCleanupPolicy`). A
 * present record is the only thing that refuses a command. The hook asks no
 * server, so a restart or a busy Viewer cannot hold up a working agent.
 *
 * The seat store stays the authority. The records are derived from it and
 * rebuilt whenever a seat changes and at Viewer start. */

/** A retired seat's process does not outlive this; its record is dropped. */
const RECORD_RETENTION_MS = 30 * 24 * 60 * 60_000;

let refreshing: Promise<void> = Promise.resolve();

/** Bring the records in line with the seat store. `retired` names the
    conversations a commit has just replaced. Rejects when any of them could
    not be read, after settling the rest. */
export function refreshRetiredSeatRecords(registry: AgentRegistry, retired: readonly string[], now = Date.now()): Promise<void> {
  const next = refreshing.catch(() => {}).then(() => refresh(registry, retired, now));
  refreshing = next;
  return next;
}

async function refresh(registry: AgentRegistry, retired: readonly string[], now: number): Promise<void> {
  const directory = retiredSeatDirectory();
  const sessionsOf = (id: string) => {
    const conversation = registry.conversation(id as ViewerConversationId, { skipColdKeyInitialization: true });
    return conversation ? registry.conversationTranscriptPaths(id as ViewerConversationId)
      .flatMap(file => sessionKeyFromTranscript(conversation.engine, file)?.sessionId ?? []) : [];
  };
  const settled = new Set<string>();
  /* One conversation that cannot be read keeps nobody else's record. The
     caller repeats the refresh until every one was read. */
  const failures: unknown[] = [];
  const attempt = async (step: () => Promise<void>) => { try { await step(); } catch (error) { failures.push(error); } };
  /* Current seats first: a conversation designated again, or given its seat
     back after a failed activation, must lose its record whatever alias the
     new designation names. */
  for (const id of new Set([...activeOrchestratorSeats().flatMap(seat => seat.conversationId ?? []), ...retired])) {
    await attempt(async () => {
      const ids = registry.conversationIds(id);
      for (const session of sessionsOf(id)) {
        await settle(directory, session, ids, now);
        settled.add(session);
      }
    });
  }
  for (const session of await sessionNames(directory)) {
    if (settled.has(session)) continue;
    await attempt(async () => {
      const record = await readRecord(directory, session);
      // The name of the current seat moves with every later rotation.
      await settle(directory, session, record?.conversationIds ?? [], now, record);
    });
  }
  if (failures.length) throw failures[0];
}

async function settle(directory: string, session: string, ids: readonly string[], now: number, known?: RetiredSeatRecord | null): Promise<void> {
  const file = path.join(directory, session);
  const retirement = seatRetirement(ids);
  if (!retirement || now - Date.parse(retirement.revokedAt) >= RECORD_RETENTION_MS) {
    await fs.rm(file, { force: true });
    return;
  }
  const record: RetiredSeatRecord = { conversationIds: [...ids], message: seatRetirementMessage(retirement) };
  const written = known === undefined ? await readRecord(directory, session) : known;
  if (JSON.stringify(written) === JSON.stringify(record)) return;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${session}.${crypto.randomUUID()}`);
  try {
    await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

async function sessionNames(directory: string): Promise<string[]> {
  try { return (await fs.readdir(directory)).filter(name => !name.startsWith(".")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function readRecord(directory: string, session: string): Promise<RetiredSeatRecord | null> {
  try {
    const value = JSON.parse(await fs.readFile(path.join(directory, session), "utf8")) as RetiredSeatRecord;
    return Array.isArray(value.conversationIds) && typeof value.message === "string" ? value : null;
  } catch { return null; }
}

export function seatRetirementNoticeText(project: string, successorConversationId: string | null): string {
  return `[Delegatus] You have been replaced as the orchestrator of «${reportHeaderName(project)}». ${successorConversationId
    ? `The current orchestrator is ${successorConversationId}.` : "The project has no current orchestrator."}
Start nothing new: shell commands, messages, tasks, pipelines and deployments from this conversation are refused. Work accepted before the change finishes by itself, and reads still work.
Hand over now: end this turn with one short list of what you left running and what is unfinished, in the language of this conversation. The current orchestrator reads it here. If a background command finishes later, end that turn at once.`;
}

export interface SeatRetirementNoticePorts {
  registry: AgentRegistry;
  client: RuntimeHostClient;
  enqueue(request: StructuredMessageRequest): Promise<StructuredMessageResult | null>;
  /** Ask whether a successor still launching has become readable or has failed. */
  settleSuccessor(project: string): Promise<void>;
}

/**
 * Tell the seat one revocation ended, once, and answer whether that is settled.
 *
 * A successor that is still launching can fail and give the seat back, so the
 * notice waits until that launch has proved readable. A conversation with no
 * live host is left alone: nothing there can act, and a message would start it.
 */
export async function noticeRetiredSeat(revocation: OrchestratorRevocation, ports: SeatRetirementNoticePorts): Promise<boolean> {
  const { registry, client } = ports;
  const ended = () => {
    const retirement = seatRetirement(registry.conversationIds(revocation.conversationId));
    return retirement?.seatEpoch === revocation.seatEpoch ? retirement : null;
  };
  if (!ended()) return true;
  const launching = () => {
    const seat = orchestratorSeatSlotFor(revocation.project).active;
    return seat?.intent.mode === "spawn" && seat.path === null;
  };
  if (launching()) {
    await ports.settleSuccessor(revocation.project);
    if (launching()) return false;
  }
  const clientMessageId = seatRetirementNoticeId(revocation.seatEpoch);
  const admission = registry.deliveryAdmissionForKey(revocation.conversationId, clientMessageId);
  if (admission.outcome === "admitted" || await client.operationStatus(clientMessageId)) return true;
  const session = await readRuntimeSession(client, { conversationId: registry.canonicalConversationId(revocation.conversationId as ViewerConversationId) });
  if (session?.host === "registering" || session?.host === "recovering") return false;
  if (session?.host !== "hosted") return true;
  const retirement = ended();
  if (!retirement) return true;
  const result = await ports.enqueue({
    conversationId: revocation.conversationId,
    path: session.artifactPath ?? revocation.path ?? "",
    clientMessageId,
    operationId: clientMessageId,
    text: seatRetirementNoticeText(retirement.project, retirement.successorConversationId),
    origin: delegatusMessageOrigin("orchestrator", retirement.project),
    // A running turn takes the notice into itself, so no second one follows.
    policy: "steer-or-queue",
    admissionGuard: () => { if (!ended()) throw new Error("the seat was designated again before its notice was sent"); },
  });
  return result === null || result.ok || !ended();
}
