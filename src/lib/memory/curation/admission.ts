import type { SpawnedTurnObservation } from "@/lib/agent/observeSpawnedTurn";
import { LAUNCH_GRACE_MS } from "./launchState";
import { defaultSeatTickAdmissionSources, type SeatTickAdmissionSources } from "@/lib/monitor/seatTickAdmissionSources";
import { archiveConversationPaths } from "@/lib/board/archivePlacement";
import { applyBoardCommand } from "@/lib/board/command";
import { boardFor } from "@/lib/board/store";
import { effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { SEAT_TICK_WAKE_INTERVAL_MS } from "@/lib/monitor/seatTick";
import { peekSeatTickState } from "@/lib/monitor/seatTickState";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { identityAlive, livenessProbe } from "@/lib/agent/accountLiveness";
import { entryOwners, ownerProcessAlive } from "@/lib/lifecycle/owners";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { roleMemoryEnabled } from "../settings";
import { RoleMemoryRefusal } from "../roleStore";
import { CURATION_TURN_LIMIT_MS } from "../roleTypes";
import { canonicalProject } from "@/lib/projects/aliases";
import { isCrossProjectRoleScope, MACHINE_SCOPE, scopeProject } from "../roleScopes";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { isLegatusScope } from "./decisionEvidence";
import { IMPORT_GAP, judgePass } from "./outcome";
import { committedScopes, machinePassAuthority, openDecisions, patchPass, readPass, readPassAuthority, passIsLive, type CuratorPass } from "./store";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { curatorCallerOf, curatorOwnerOf } from "./guard";
import { importBatchAccountingGap } from "../importCuration";
import { syncCurationOpen } from "../importSync";

/** Shared launch and recovery admission, also loaded by the scanner worker. */
export interface CurationAdmissionPorts {
  sources: SeatTickAdmissionSources;
  archive?: (pass: CuratorPass) => void;
}
export type AdmissionHoldKind = "memoryOff" | "wakesOff" | "curatorOff" | "update" | "deployment";
/** In the engines position only an import pass of the synced import is admitted (memory-source-switch.md §4.9). */
export function admissionHold(project: string, ports: CurationAdmissionPorts, pass?: Pick<CuratorPass, "importBatch"> | null): { kind: AdmissionHoldKind; text: string } | null {
  if (!roleMemoryEnabled() && !syncCurationOpen(pass?.importBatch?.importId)) return { kind: "memoryOff", text: "curation: paused, memory off" };
  const settings = effectiveSeatTickSettings(ports.sources.settings(project), ports.sources.now(), SEAT_TICK_WAKE_INTERVAL_MS);
  if (!settings.enabled) return { kind: "wakesOff", text: "curation: paused, wakes off" };
  if (settings.curation?.enabled === false) return { kind: "curatorOff", text: "curation: paused, curator off" };
  if (activeDrain()) return { kind: "update", text: "curation: held for the automatic update" };
  const deployment = ports.sources.latestDeployment();
  if (deployment.state === "ok" && deployment.value && !deployment.value.terminal) return { kind: "deployment", text: "curation: waits, a deployment is running" };
  return null;
}
export function admissionHeld(project: string, ports: CurationAdmissionPorts, pass?: Pick<CuratorPass, "importBatch"> | null): string | null {
  return admissionHold(project, ports, pass)?.text ?? null;
}
export function curationTimedOut(pass: CuratorPass, now: number): boolean {
  return now - Date.parse(pass.launchedAt ?? pass.claimedAt) >= CURATION_TURN_LIMIT_MS;
}
function hostEvidence(project: string, ports: CurationAdmissionPorts, pass?: CuratorPass, callerId?: string) {
  const now = ports.sources.now();
  const settings = effectiveSeatTickSettings(ports.sources.settings(project), now, SEAT_TICK_WAKE_INTERVAL_MS);
  if (settings.curation?.enabled === false) return { held: "curator off" } as const;
  if (!settings.enabled) return { held: "seat wakes off" } as const;
  const seat = ports.sources.seatFor(project).active;
  if (!seat?.conversationId) return { held: "no designated seat" } as const;
  const registry = ports.sources.registry();
  const seatId = seat.conversationId as `conversation_${string}`;
  const facts = callerId ? registry.curatorAdmissionFacts(seatId, pass?.clientAttemptId, callerId) : undefined;
  const conversation = facts ? facts.seat : registry.conversation(seatId);
  if (!conversation || conversation.supersededBy) return { held: "designated seat missing or retired" } as const;
  const curatorSnapshot = (id: string) => facts?.snapshot ?? registry.curatorConversationSnapshot(id);
  let admitted = false;
  if (pass) {
    const current = readPassAuthority(pass.id);
    if (!current || !passIsLive(current) || machinePassAuthority()?.id !== pass.id
      || current.project !== project || current.clientAttemptId !== pass.clientAttemptId
      || pass.conversationId && current.conversationId !== pass.conversationId
      || pass.launchId && current.launchId !== pass.launchId) return { held: "curation pass ownership lost" } as const;
    const owner = current.admittedHost;
    if (owner && (owner.conversationId !== seat.conversationId || owner.seatEpoch !== seat.seatEpoch
      || owner.designatedAt !== (seat.designatedAt ?? null))) return { held: "designated seat changed" } as const;
    // A saved launch preparation alone grants no extension. Only the exact
    // scheduled receipt may retain the fresh admission that prepared it.
    if (owner && current.launchedAt && current.state !== "claimed") {
      const receipt = facts ? facts.receipt : registry.spawnReceiptForClientAttempt(current.clientAttemptId);
      if (receipt && (!receipt.rejection && !["failed", "conflicted"].includes(receipt.state) || current.conversationId)) {
        if (current.conversationId && current.conversationId !== receipt.conversationId
          || current.launchId && current.launchId !== receipt.launchId) return { held: "curator receipt changed" } as const;
        try {
          curatorOwnerOf(receipt.conversationId, curatorSnapshot(receipt.conversationId));
        } catch (error) {
          if (!(error instanceof RoleMemoryRefusal)) throw error;
          return { held: "curator receipt no longer owns the admitted pass" } as const;
        }
        admitted = true;
      }
    }
  }
  // The tick stamps this only on confirmed delivery and retains it across rotations.
  // Epoch and designation prevent a predecessor's delivery from admitting a successor.
  const tick = peekSeatTickState(project);
  const wakeAt = Date.parse(tick.lastWakeAt ?? "");
  if (tick.accounting?.gap || tick.seatEpoch !== seat.seatEpoch || !Number.isFinite(wakeAt)
    || seat.designatedAt && wakeAt < Date.parse(seat.designatedAt)
    || wakeAt > now || !admitted && now - wakeAt > 2 * settings.wakeIntervalMs) return { held: "no delivered seat wake within two intervals" } as const;
  return { held: null, seat, wakeAt, curatorSnapshot,
    custody: { conversationId: seat.conversationId, seatEpoch: seat.seatEpoch, designatedAt: seat.designatedAt ?? null } } as const;
}

/** Synchronous admission evidence for memory writers. Probe only this seat's
 * recorded processes; a setting or an unproven launch cannot host a curator. */
export function curationAvailable(project: string, sources = defaultSeatTickAdmissionSources()): boolean {
  const ports = { sources };
  if (admissionHeld(project, ports)) return false;
  const evidence = hostEvidence(project, ports);
  if (evidence.held !== null) return false;
  const snapshot = sources.registry().livenessConversationSnapshot(evidence.seat.conversationId!);
  const probe = livenessProbe();
  return Object.values(snapshot.entries).some(entry =>
    entryOwners(entry, probe).owners.some(owner => ownerProcessAlive(owner, probe)));
}

/** Whether a pass could read `scope`. Every host's pass covers the machine and
 * cross-project role scopes, so any active seat can host a pass for them. The
 * service project's scopes travel the same way, because it hosts no pass. A
 * project's own scopes belong to that project's host alone. */
export function curationAvailableForScope(scope: string, writer: string, sources = defaultSeatTickAdmissionSources()): boolean {
  const shared = scope === MACHINE_SCOPE || isCrossProjectRoleScope(scope) || isLegatusScope(scope);
  const hosts = shared ? [...sources.activeSeats(), writer] : [scopeProject(scope) ?? writer];
  return [...new Set(hosts.map(canonicalProject))].filter(project => !isLegatusProject(project)).sort().some(project => curationAvailable(project, sources));
}

export async function hostAdmission(project: string, ports: CurationAdmissionPorts, pass?: CuratorPass, callerId?: string) {
  const evidence = hostEvidence(project, ports, pass, callerId);
  if (evidence.held !== null) return evidence;
  const { seat } = evidence;
  const records = await ports.sources.liveness({ conversationId: seat.conversationId!, stallAfterMs: 30 * 60_000, limit: 1 }).catch(() => []);
  const record = records.find(row => row.conversationId === seat.conversationId);
  if (!record || record.host.state !== "alive" || record.lifecycle === "gone" || !record.host.pid) return { held: "designated seat host is not live" } as const;
  // Use the shared liveness probe again at synchronous spawn fences, including deferred work.
  const probe = livenessProbe();
  const identity = { pid: record.host.pid, startIdentity: probe.processIdentity(record.host.pid) };
  const verify = () => {
    const fresh = hostEvidence(project, ports, pass, callerId);
    if (fresh.held !== null) return fresh;
    if (fresh.seat.conversationId !== seat.conversationId || fresh.seat.seatEpoch !== seat.seatEpoch) return { held: "designated seat changed" } as const;
    return identityAlive(identity, probe) ? fresh : { held: "designated seat host is not live" } as const;
  };
  const guard = () => verify().held;
  const held = guard();
  return held ? { held } as const : { held: null, wakeAt: evidence.wakeAt, custody: evidence.custody, guard, verify } as const;
}

/** Only the intended conversation may supply terminal evidence. Defer
 * loading the turn observer on the scanner's ordinary admission path. */
export async function observeCuratorTurn(pass: CuratorPass, sources: SeatTickAdmissionSources) {
  const { observeSpawnedTurn } = await import("@/lib/agent/observeSpawnedTurn");
  return observeSpawnedTurn(pass, {
    registry: sources.registry, now: sources.now,
    liveness: async query => (await sources.liveness(query)).filter(row => row.conversationId === query?.conversationId),
  }, undefined, LAUNCH_GRACE_MS);
}

/** A delayed poll may still find a timely completion. Require the recorded
 * end of the same conversation and launch, within the original window. */
export function completedByDeadline(pass: CuratorPass, observed: SpawnedTurnObservation) {
  if (observed.state !== "ended" || !observed.completedAt || !observed.conversationId
    || observed.conversationId !== pass.conversationId || (pass.launchId && pass.launchId !== observed.launchId)) return false;
  const start = Date.parse(pass.launchedAt ?? pass.claimedAt);
  const end = Date.parse(observed.completedAt);
  return end >= start && end <= start + CURATION_TURN_LIMIT_MS;
}

/** Admission shared by ordinary message/resume recovery for curator conversations. */
export async function curatorRecoveryGuard(conversationId: string, sources = defaultSeatTickAdmissionSources()): Promise<() => CuratorPass> {
  const snapshot = withViewerOperation("memory.curation-admission", () => sources.registry().curatorConversationSnapshot(conversationId));
  const pass = curatorCallerOf(conversationId, snapshot);
  const ports: CurationAdmissionPorts = { sources };
  const host = await hostAdmission(pass.project, ports, pass, conversationId);
  if (host.held !== null) {
    settle(pass, ports, `abandoned: ${host.held}`);
    throw new DeliveryAdmissionRefusedError(`curation pass abandoned: ${host.held}`);
  }
  const terminal = curationTimedOut(pass, sources.now()) ? await observeCuratorTurn(pass, sources) : undefined;
  const assert = () => {
    const current = readPassAuthority(pass.id);
    if (!current || !passIsLive(current) || machinePassAuthority()?.id !== pass.id || current.project !== pass.project) {
      throw new DeliveryAdmissionRefusedError("curation pass is no longer live on its admitted host");
    }
    if (curationTimedOut(current, sources.now())) {
      // A previously returned synchronous guard cannot observe a completion.
      // Refuse the write and leave settlement to the next sweep in that case.
      if (terminal && completedByDeadline(current, terminal)) {
        settle(current, ports, terminal.turnError ? "turn-error" : null, terminal.finalText);
        throw new DeliveryAdmissionRefusedError("curation pass has already ended");
      }
      if (terminal) settle(current, ports, "timed-out");
      throw new DeliveryAdmissionRefusedError("curation pass timed-out");
    }
    const verified = host.verify();
    if (verified.held !== null) {
      settle(current, ports, `abandoned: ${verified.held}`);
      throw new DeliveryAdmissionRefusedError(`curation pass abandoned: ${verified.held}`);
    }
    const held = admissionHeld(pass.project, ports, current);
    if (held) throw new DeliveryAdmissionRefusedError(held);
    return curatorCallerOf(conversationId, verified.curatorSnapshot(conversationId));
  };
  assert();
  return assert;
}

function archive(pass: CuratorPass, sources: SeatTickAdmissionSources) {
  if (!pass.conversationId && !pass.transcriptPath) return;
  const snapshot = pass.conversationId ? sources.registry().curatorConversationSnapshot(pass.conversationId) : sources.registry().conversationDeliverySnapshot({ path: pass.transcriptPath ?? "" });
  const conversation = pass.conversationId ? snapshot.conversations[pass.conversationId as `conversation_${string}`] : null;
  const paths = [...new Set([...(conversation?.generations.map(g => g.path) ?? []), ...(pass.transcriptPath ? [pass.transcriptPath] : []), ...(pass.launchId ? [`spawn:${pass.launchId}`] : [])])];
  if (paths.length) archiveConversationPaths(pass.project, "archive", paths, snapshot, { boardFor, applyBoardCommand: (input, record) => applyBoardCommand(input, { registrySnapshot: () => record }) });
}
export function settle(pass: CuratorPass, ports: CurationAdmissionPorts, failure: string | null, finalText?: string | null, detail: string | null = null) {
  const current = readPassAuthority(pass.id);
  if (!current || !passIsLive(current)) return current?.failure?.startsWith("abandoned:") ? `curation: failed, ${current.failure}` : null;
  const accountingGap = !failure || current.evidence ? importBatchAccountingGap(current) : null;
  const settledFailure = failure ?? (accountingGap ? `${IMPORT_GAP}: ${accountingGap}` : null);
  // A pass claimed by an earlier release left no record of its reads. It keeps
  // the reading that release gave it.
  const verdict = current.evidence
    ? judgePass(current, settledFailure, readPass(current.id)?.counts ?? current.counts, committedScopes(current),
      settledFailure ? openDecisions(current, []) : 0, !!accountingGap)
    : settledFailure === "timed-out" ? { state: "partial" as const, failure: null, partialReason: "timed-out" as const }
      : { state: settledFailure ? "failed" as const : "succeeded" as const, failure: settledFailure };
  // Final state releases the machine claim even if archive placement is unavailable.
  const next = patchPass(pass.id, {
    ...verdict, endedAt: new Date(ports.sources.now()).toISOString(), ...(finalText ? { finalText } : {}), launchWait: null,
    launchDetail: detail ?? (verdict.state !== "succeeded" ? current.evidence?.readFailure ?? null : null),
  })!;
  const counts = readPass(next.id)?.counts ?? next.counts;
  const status = next.state === "partial" ? `partial, resumable (${next.failure ?? next.partialReason})` : "settled";
  const message = next.state === "failed" ? `curation: failed, ${next.failure}${detail ? `: ${detail}` : ""}`
    : `curation: ${status} ${pass.id}, ${counts.calls} calls, ${counts.changed} rules changed`;
  try { (ports.archive ?? (p => archive(p, ports.sources)))(next); }
  catch { return `${message}; archive placement pending`; }
  return message;
}
