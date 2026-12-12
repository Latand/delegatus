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
import { canonicalProject } from "@/lib/projects/aliases";
import { isCrossProjectRoleScope, MACHINE_SCOPE, scopeProject } from "../roleScopes";
import { machinePassAuthority, patchPass, readPass, readPassAuthority, passIsLive, type CuratorPass } from "./store";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { curatorCallerOf, curatorOwnerOf } from "./guard";
import { HANDOFF_PENDING, seatHandoffHold } from "./handoff";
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
/** The same finite turn bound applies to reconciliation, tools and recovery. */
export const CURATION_TURN_LIMIT_MS = 60 * 60_000;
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
  let incumbent: CuratorPass | undefined;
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
          const verified = curatorOwnerOf(receipt.conversationId, curatorSnapshot(receipt.conversationId));
          if (verified.id !== current.id) return { held: "curator receipt changed" } as const;
        } catch (error) {
          if (!(error instanceof RoleMemoryRefusal)) throw error;
          return { held: "curator receipt no longer owns the admitted pass" } as const;
        }
        admitted = true;
        // A 202 response can leave a completed, bound launch in "launching".
        if (current.conversationId && current.launchId && receipt.state === "completed") incumbent = current;
      }
    }
    if (current.seatHandoff && !incumbent) return { held: "curator receipt no longer owns the admitted pass" } as const;
  }
  // The tick stamps this only on confirmed delivery and retains it across rotations.
  // Epoch and designation prevent a predecessor's delivery from admitting a successor.
  const tick = peekSeatTickState(project);
  const wakeAt = Date.parse(tick.lastWakeAt ?? "");
  if (tick.accounting?.gap || tick.seatEpoch !== seat.seatEpoch || !Number.isFinite(wakeAt)
    || seat.designatedAt && wakeAt < Date.parse(seat.designatedAt)
    || wakeAt > now || !admitted && now - wakeAt > 2 * settings.wakeIntervalMs) return { held: "no delivered seat wake within two intervals" } as const;
  return { held: null, seat, wakeAt, curatorSnapshot, incumbent,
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
 * cross-project role scopes, so any active seat can host a pass for them; a
 * project's own scopes belong to that project's host alone. */
export function curationAvailableForScope(scope: string, writer: string, sources = defaultSeatTickAdmissionSources()): boolean {
  const shared = scope === MACHINE_SCOPE || isCrossProjectRoleScope(scope);
  const hosts = shared ? [...sources.activeSeats(), writer] : [scopeProject(scope) ?? writer];
  return [...new Set(hosts.map(canonicalProject))].sort().some(project => curationAvailable(project, sources));
}

export async function hostAdmission(project: string, ports: CurationAdmissionPorts, pass?: CuratorPass, callerId?: string) {
  const evidence = hostEvidence(project, ports, pass, callerId);
  if (evidence.held !== null) return evidence;
  const { seat } = evidence;
  const records = await ports.sources.liveness({ conversationId: seat.conversationId!, stallAfterMs: 30 * 60_000, limit: 1 }).catch(() => []);
  const record = records.find(row => row.conversationId === seat.conversationId);
  const pid = record?.host.state === "alive" && record.lifecycle !== "gone" ? record.host.pid : null;
  // Use the shared liveness probe again at synchronous spawn fences, including deferred work.
  const probe = livenessProbe();
  const identity = pid ? { pid, startIdentity: probe.processIdentity(pid) } : null;
  // The deployment verifier loads Bun SQLite. Keep it off the scanner and launch paths.
  const proof = evidence.incumbent?.seatHandoff ? await import("@/runtime-host/candidateLiveHandoff") : null;
  const verify = () => {
    const fresh = hostEvidence(project, ports, pass, callerId);
    if (fresh.held !== null) return fresh;
    if (fresh.seat.conversationId !== seat.conversationId || fresh.seat.seatEpoch !== seat.seatEpoch) return { held: "designated seat changed" } as const;
    if (evidence.incumbent && !fresh.incumbent) return { held: "curator receipt changed" } as const;
    const alive = identityAlive(identity, probe);
    if (fresh.incumbent) {
      const current = fresh.incumbent;
      const held = seatHandoffHold(current, ports.sources, alive && record?.host.kind === "structured" ? identity : null, proof);
      // Only ordinary reconciliation may inspect an already finished turn
      // after the deadline. No caller or pending transfer gets extra time.
      if ((callerId || current.seatHandoff || held === HANDOFF_PENDING) && curationTimedOut(current, ports.sources.now())) {
        return { held: "timed-out" } as const;
      }
      if (held) return { held } as const;
    }
    return alive ? fresh : { held: "designated seat host is not live" } as const;
  };
  const guard = () => verify().held;
  const held = guard();
  return held ? { held } as const : { held: null, wakeAt: evidence.wakeAt, custody: evidence.custody, guard, verify } as const;
}

/** A pending transfer can refuse work without releasing the machine claim. */
export function handleHostHold(pass: CuratorPass, ports: CurationAdmissionPorts, held: string) {
  if (held === HANDOFF_PENDING) return `curation: ${held}`;
  return settle(pass, ports, held === "timed-out" ? held : `abandoned: ${held}`);
}

/** Admission shared by ordinary message/resume recovery for curator conversations. */
export async function curatorRecoveryGuard(conversationId: string, sources = defaultSeatTickAdmissionSources()): Promise<() => CuratorPass> {
  const snapshot = withViewerOperation("memory.curation-admission", () => sources.registry().curatorConversationSnapshot(conversationId));
  const pass = curatorCallerOf(conversationId, snapshot);
  const ports: CurationAdmissionPorts = { sources };
  const host = await hostAdmission(pass.project, ports, pass, conversationId);
  const refuse = (held: string): never => {
    handleHostHold(pass, ports, held);
    throw new DeliveryAdmissionRefusedError(held === HANDOFF_PENDING || held === "timed-out"
      ? `curation pass ${held}` : `curation pass abandoned: ${held}`);
  };
  if (host.held !== null) return refuse(host.held);
  const assert = () => {
    const current = readPassAuthority(pass.id);
    if (!current || !passIsLive(current) || machinePassAuthority()?.id !== pass.id || current.project !== pass.project) {
      throw new DeliveryAdmissionRefusedError("curation pass is no longer live on its admitted host");
    }
    if (curationTimedOut(current, sources.now())) {
      settle(current, ports, "timed-out");
      throw new DeliveryAdmissionRefusedError("curation pass timed-out");
    }
    const verified = host.verify();
    if (verified.held !== null) return refuse(verified.held);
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
export function settle(pass: CuratorPass, ports: CurationAdmissionPorts, failure: string | null, finalText?: string | null) {
  const current = readPassAuthority(pass.id);
  if (!current || !passIsLive(current)) return current?.failure?.startsWith("abandoned:") ? `curation: failed, ${current.failure}` : null;
  const accountingGap = !failure ? importBatchAccountingGap(current) : null;
  const settledFailure = failure ?? (accountingGap ? `import-accounting: ${accountingGap}` : null);
  // Final state releases the machine claim even if archive placement is unavailable.
  const next = patchPass(pass.id, { state: settledFailure ? "failed" : "succeeded", failure: settledFailure, endedAt: new Date(ports.sources.now()).toISOString(), ...(finalText ? { finalText } : {}) });
  if (!next) return null;
  const counts = readPass(next.id)?.counts ?? next.counts;
  const detail = `curation: ${next.state === "failed" ? `failed, ${next.failure}` : `settled ${pass.id}, ${counts.calls} calls, ${counts.changed} rules changed`}`;
  try { (ports.archive ?? (p => archive(p, ports.sources)))(next); }
  catch { return `${detail}; archive placement pending`; }
  return detail;
}
