import fs from "node:fs";
import crypto from "node:crypto";
import { agentRegistry, type AgentRegistryEntry } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { structuredClaimIdentity } from "@/lib/agent/structuredClaimIdentity";
import { procBackend } from "@/lib/proc";
import { processIdentityStatus, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";
import { differentKernelBoot } from "@/lib/runtime/agentScope";
import { agentScopeCommand, recordedAgentScope } from "@/lib/runtime/agentScope";
import { releasedAgentScopesOf } from "@/lib/runtime/agentScopeLeftovers";
import { hostlessConversationEvidence } from "@/lib/runtime/hostlessRegistryEvidence";
import type { PipelineStageHostRef } from "./types";
import type { HostTerminationProgress } from "./hostTerminationProof";
import type { IdleStopBinding } from "./stageControlCustody";

export function recordedProcessTerminated(identity: ProcessIdentity, writerExit = false): boolean {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0) return false;
  try {
    const currentBoot = systemBootEpoch();
    if (process.platform === "linux") {
      const namespace = fs.readlinkSync("/proc/self/ns/pid");
      if (!currentBoot?.endsWith(`:pidns:${namespace}`) || Number(fs.readlinkSync("/proc/self")) !== process.pid) return false;
    }
    // A verified kernel reboot ends the old process even without a start
    // token. A different PID namespace leaves its old process unobservable.
    if (process.platform === "linux" && identity.bootEpoch && currentBoot && identity.bootEpoch !== currentBoot) {
      return differentKernelBoot(identity.bootEpoch, currentBoot);
    }
    return processIdentityStatus(identity, {
      pidAlive: pid => {
        if (process.platform !== "linux") return procBackend.pidAlive(pid);
        try { fs.statSync(`/proc/${pid}`); return true; }
        catch (error) {
          if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            // A hidden live PID or an unavailable proc mount is unknown.
            try { process.kill(pid, 0); }
            catch (probeError) {
              if ((probeError as NodeJS.ErrnoException).code === "ESRCH") return false;
              throw probeError;
            }
          }
          throw error;
        }
      },
      processIdentity: pid => procBackend.processIdentity(pid),
      bootEpoch: () => currentBoot,
    }) === "dead" || writerExit && procBackend.processExited(identity.pid);
  } catch { return false; }
}

/** Retained native waiters and captured descendants belong to the exit proof.
 * Unreadable kernel evidence and incomplete live identities keep it open. */
export type HostTerminationProbe = { terminated: boolean; progress?: HostTerminationProgress; checked: number; sourceRevision?: string;
  /** The evidence moved under this read, so it says nothing either way. */
  changed?: true;
  /** A scope an exited engine released, still holding what it started. */
  loadedScope?: string };
export type HostTerminationInput = { owner: string; identities: readonly ProcessIdentity[]; identitySources?: readonly (readonly ProcessIdentity[])[];
  /** A retry asks only whether the earlier writer is gone: every thread has
      exited, even before reaping, and a mark left on an ended row is no work. */
  writerExit?: true;
  identitySourceRevision?: string; progress?: HostTerminationProgress; limit?: number;
  parkedRefusalStop?: { binding: IdleStopBinding; delivered: boolean };
  scopeState?: (unit: string) => Promise<string> };
// The checkpoint token holds bounded dependency evidence, never a registry-wide
// revision. Weak ownership makes replacing the registry object a refusal too.
const registryOwners = new WeakMap<ReturnType<typeof agentRegistry>, string>();
function registryOwner(registry: ReturnType<typeof agentRegistry>): string {
  let owner = registryOwners.get(registry);
  if (!owner) { owner = crypto.randomUUID(); registryOwners.set(registry, owner); }
  return owner;
}

type LaunchEvidenceKey = { launchId: string; sessionKey: IdleStopBinding["sessionKey"]; path: string };

function hostExitIdentities(entry: AgentRegistryEntry): ProcessIdentity[] {
  const domain = entry.structuredHost?.signalDomain;
  // The writer claim belongs to the Viewer and can outlive this host.
  return [entry.structuredHost?.process, entry.structuredHost?.exitProcess, entry.paneAgent, entry.hostExitProcess,
    domain?.monitor, domain?.bubblewrap, domain?.init, domain?.native]
    .filter((identity): identity is ProcessIdentity => Boolean(identity));
}

function launchExitEvidence(registry: ReturnType<typeof agentRegistry>, key: LaunchEvidenceKey) {
  const row = registry.hostEntry(key.sessionKey);
  const entry = row?.structuredHostOperationId === key.launchId && row.artifactPath === key.path ? row : null;
  // A replacement in the same session can still hold waiters tagged with
  // the original launch ID. Its own processes and scope belong to it.
  const waiters = entry ? [] : row?.pendingHostExits?.filter(exit => exit.launchId === null || exit.launchId === key.launchId)
    .map(exit => exit.process) ?? [];
  const revision = crypto.createHash("sha256").update(JSON.stringify([
    entry && [entry.status, entry.pendingAction, hostExitIdentities(entry), recordedAgentScope(entry.structuredHost),
      entry.pendingHostExits, entry.structuredTerminationSurvivors], waiters,
  ])).digest("hex");
  return { entry, waiters, revision };
}

/** A release marks a working host for the next Viewer. When that Viewer does
 * not adopt it, the row ends with the mark still on it and nothing clears it.
 * The processes and scopes the row records are still proven one by one. The
 * claim is read from the row itself: the paged evidence does not carry it. */
function endedHandoff(registry: ReturnType<typeof agentRegistry>, entry: AgentRegistryEntry): boolean {
  if (entry.pendingAction !== "handoff" || entry.status !== "dead" && entry.status !== "unhosted") return false;
  const row = registry.hostEntry(entry.key);
  if (!row) return false;
  if (!row.claimOwner) return true;
  const owner = structuredClaimIdentity(row.claimOwner);
  return owner !== null && recordedProcessTerminated(owner);
}

export async function probePipelineStageHostTermination(target: PipelineStageHostRef, input: HostTerminationInput): Promise<HostTerminationProbe> {
  const unknown: HostTerminationProbe = { terminated: false, checked: 0 };
  const changed: HostTerminationProbe = { ...unknown, changed: true };

  try {
    const limit = Math.floor(Math.max(0, Math.min(64, input.limit ?? 64)));
    // Preparation, source reads, scope probes and PID probes share this tick
    // budget. A zero budget returns before cloning conversation history.
    if (limit < 8 || (input.identitySources?.length ?? 0) > 64) return unknown;
    const registry = agentRegistry();
    const owner = input.owner, identitySourceRevision = input.identitySourceRevision;
    const identities = input.identities, externalSources = input.identitySources;
    const stop = input.parkedRefusalStop;
    const inputCurrent = () => input.owner === owner && input.identitySourceRevision === identitySourceRevision
      && input.identities === identities && input.identitySources === externalSources && input.parkedRefusalStop === stop;
    const selectedTarget = { conversationId: target.conversationId?.startsWith("conversation_") ? target.conversationId : null,
      path: target.agentPath };
    if (stop && (!target.launchId || target.conversationId !== stop.binding.conversationId
      || target.agentPath !== stop.binding.transcriptPath || !identities.length)) return unknown;
    const launchKey = stop && { launchId: target.launchId!, sessionKey: stop.binding.sessionKey, path: stop.binding.transcriptPath };
    const launch = launchKey && launchExitEvidence(registry, launchKey);
    const conversation = launch ? null : registry.livenessConversationIdentity(selectedTarget);
    if (!conversation && !launch) return unknown;
    // Only delivered confirms runtime settlement of the captured tree and
    // scope when the launch row and its teardown evidence are unavailable.
    if (launch && !launch.entry && !stop?.delivered) return unknown;
    const sourceRevision = launch
      ? JSON.stringify(["launch", registryOwner(registry), launchKey, launch.revision])
      : JSON.stringify([registryOwner(registry), selectedTarget, conversation]);
    const sourceCurrent = () => pipelineStageHostTerminationSourceCurrent(sourceRevision);
    const sequence = crypto.createHash("sha256").update(JSON.stringify(conversation
      ? ["termination-sequence-v3", owner, registry.filename, identitySourceRevision ?? null, conversation.id,
        conversation.version, conversation.aliases, target.agentPath, systemBootEpoch()]
      : ["launch-termination", owner, identitySourceRevision ?? null, sourceRevision, identities, systemBootEpoch()])).digest("hex");
    // The caller's revision attests to large external arrays without reading
    // all their elements on every tick. Unversioned inputs get a fresh proof.
    const resumable = identitySourceRevision !== undefined || identities.length === 0 && !externalSources?.length;
    const sameSequence = resumable && input.progress?.sequence === sequence;
    // A changed dependency discards the entire traversal, including its flags
    // and external identity sources. Never read the old offset first.
    const generationOffset = sameSequence ? input.progress?.generationNext ?? 0 : 0;
    const generationPageLimit = Math.max(1, Math.min(8, Math.floor(limit / 8)));
    const page = conversation && registry.livenessConversationPage(conversation.id, generationOffset, generationPageLimit);
    const current = page && conversation && page.snapshot.conversations[conversation.id];
    if (page && (!sourceCurrent() || page.currentEvidence !== conversation?.version)) return changed;
    if (page && (!current || page.totalGenerations === 0
      || current.generations.some(generation => !page.snapshot.entries[`${current.engine}:${generation.id}`]))) return unknown;
    const registryIdentitySources: ProcessIdentity[][] = launch?.waiters.length ? [launch.waiters] : [];
    const entries = page ? Object.values(page.snapshot.entries) : launch?.entry ? [launch.entry] : [];
    const scopes = new Map<string, ReturnType<typeof recordedAgentScope>>();
    for (const entry of entries) {
      if (entry.pendingAction && !(input.writerExit && endedHandoff(registry, entry))) return unknown;
      const scope = recordedAgentScope(entry.structuredHost);
      if (scope) scopes.set(`${scope.unit}\u0000${scope.bootEpoch ?? ""}`, scope);
      const recorded = hostExitIdentities(entry);
      if (!recorded.length && !["dead", "unhosted"].includes(entry.status)) return unknown;
      if (recorded.length) registryIdentitySources.push(recorded);
      if (entry.pendingHostExits?.length) {
        const exits = launchKey
          ? entry.pendingHostExits.filter(exit => exit.launchId === null || exit.launchId === launchKey.launchId)
          : entry.pendingHostExits;
        if (exits.length) registryIdentitySources.push(new Proxy([] as ProcessIdentity[], { get: (_target, key) => {
          if (key === "length") return exits.length;
          if (typeof key === "string" && /^(0|[1-9]\d*)$/.test(key)) return exits[Number(key)]?.process;
          return undefined;
        } }));
      }
      if (entry.structuredTerminationSurvivors?.length) registryIdentitySources.push(entry.structuredTerminationSurvivors);
    }
    // A released scope left its row for a durable record, written first, so it
    // is read after the rows. It still holds what the exited engine started.
    const rowKeys = new Set(entries.map(entry => sessionKeyId(entry.key)));
    if (launchKey) rowKeys.add(sessionKeyId(launchKey.sessionKey));
    const released = new Set<string>();
    for (const scope of await releasedAgentScopesOf(registry.filename, rowKeys)) {
      if (scope.bootEpoch) released.add(scope.unit);
      scopes.set(`${scope.unit}\u0000${scope.bootEpoch ?? ""}`, scope);
    }
    if (!inputCurrent() || !sourceCurrent()) return changed;
    // A root PID can disappear while a detached child remains in its recorded
    // systemd scope. The scope is the ownership boundary, including legacy
    // memory.unit records. Only not-found (or a proven earlier kernel boot)
    // establishes that the scope has gone; unreadable and loaded scopes stay
    // unconfirmed.
    for (const scope of scopes.values()) {
      if (!scope) continue;
      const currentBoot = systemBootEpoch();
      if (scope.bootEpoch && currentBoot && scope.bootEpoch !== currentBoot) {
        if (differentKernelBoot(scope.bootEpoch, currentBoot)) continue;
        return unknown;
      }
      try {
        const loadState = input.scopeState ? await input.scopeState(scope.unit)
          : await agentScopeCommand(["show", "--value", "-p", "LoadState", scope.unit]);
        if (!inputCurrent() || !sourceCurrent()) return changed;
        if (loadState !== "not-found") return released.has(scope.unit) ? { ...unknown, loadedScope: scope.unit } : unknown;
      } catch { return unknown; }
    }
    const preparationCost = (current?.generations.length ?? 0) + entries.length + scopes.size;
    if (preparationCost >= limit) return unknown;
    const firstPage = generationOffset === 0;
    const identitySources = [...(firstPage && identities.length ? [identities] : []),
      ...(firstPage ? externalSources ?? [] : []), ...registryIdentitySources];
    const identityCount = identitySources.reduce((count, source) => count + source.length, 0);
    // The owner and registry row custody fence the source. Keep the identity
    // list in its recorded order and resume by index: sorting and deduplicating
    // the full retained tree made even a zero-probe checkpoint O(tree size).
    const pageEvidence = page && current ? current.generations.map(generation => {
      const entry = page.snapshot.entries[`${current.engine}:${generation.id}`];
      return [generation.id, generation.path, entry?.updatedAt ?? null, entry?.structuredHost?.process ?? null,
        entry?.structuredHost?.exitProcess ?? null, entry?.structuredTerminationCaptureId ?? null];
    }) : [];
    const source = crypto.createHash("sha256").update(JSON.stringify(["termination-page-v2", sequence,
      page?.offset, page?.nextOffset, pageEvidence, firstPage ? identityCount : null])).digest("hex");
    const samePage = sameSequence && input.progress?.source === source
      && input.progress.generationNext === generationOffset && input.progress.next <= identityCount;
    let next = samePage ? input.progress!.next : 0;
    let checked = 0;
    const identityLimit = limit - preparationCost;
    while (next < identityCount && checked < identityLimit) {
      checked++;
      let at = next, identity: ProcessIdentity | undefined;
      for (const identities of identitySources) {
        if (at < identities.length) { identity = identities[at]; break; }
        at -= identities.length;
      }
      if (!identity) return unknown;
      if (!recordedProcessTerminated(identity, input.writerExit)) break;
      next++;
    }
    if (!inputCurrent() || !sourceCurrent()) return changed;
    const targetPathMatched = Boolean(sameSequence && input.progress?.targetPathMatched)
      || pageEvidence.some(([, pathname]) => pathname === target.agentPath);
    const identitySeen = Boolean(sameSequence && input.progress?.identitySeen) || identityCount > 0;
    if (next !== identityCount) return { terminated: false,
      progress: { source, next, generationNext: generationOffset, sequence, targetPathMatched, identitySeen }, checked, sourceRevision };
    if (page && !page.complete) {
      return { terminated: false, progress: { source, next: 0, generationNext: page.nextOffset,
        sequence, targetPathMatched, identitySeen }, checked, sourceRevision };
    }
    // A row that ended without ever recording a process leaves none to prove.
    // Open launches, pending work, claims and panes keep it unverified.
    if (!identitySeen && !(input.writerExit && conversation
      && hostlessConversationEvidence(registry.readOnlySnapshot(), conversation.id))) return unknown;
    if (current && target.agentPath && !targetPathMatched && !registry.livenessConversationPathMatches(current.id, target.agentPath)) return unknown;
    return { terminated: true, progress: { source, next, generationNext: generationOffset, sequence }, checked, sourceRevision };
  } catch { return unknown; }
}

/** Synchronous fence used inside the SQLite write checkpoint after async scope
 * evidence and all bounded process pages have completed. */
export function pipelineStageHostTerminationSourceCurrent(sourceRevision: string): boolean {
  try {
    const registry = agentRegistry();
    const source = JSON.parse(sourceRevision);
    if (source[0] === "launch") {
      const [, owner, key, revision] = source as [string, string, LaunchEvidenceKey, string];
      return registryOwners.get(registry) === owner && launchExitEvidence(registry, key).revision === revision;
    }
    const [owner, target, evidence] = source as [string,
      { conversationId: string | null; path: string | null }, ReturnType<typeof registry.livenessConversationIdentity>];
    return registryOwners.get(registry) === owner
      && JSON.stringify(registry.livenessConversationIdentity(target)) === JSON.stringify(evidence);
  } catch { return false; }
}

/** Point probe for callers without durable progress. */
export async function pipelineStageHostTerminated(target: PipelineStageHostRef): Promise<boolean> {
  return (await probePipelineStageHostTermination(target, { owner: "point-probe", identities: [] })).terminated;
}
