import type { OrchestratorDeputy } from "./deputies";
import type { OrchestratorRevocation, OrchestratorSeat } from "./seats";

/* Durable manager authority (the fix for the measured null-pid refusal).
 *
 * Designation is logical and durable; authority used to be physical and
 * ephemeral — an MCP caller was the manager only while the registry happened to
 * have recorded a live host pid for its conversation. The measured failure was
 * a correctly designated manager whose registry entry carried NO host pids at
 * all: the caller resolved to "unidentified" and every manager-only tool
 * refused it, forever, while its host was demonstrably alive.
 *
 * This module is the durable half of the replacement. WHO is calling is now
 * resolved from the spawn capability the Viewer minted at admission and
 * injected into the launch environment (see `callerAuthority.ts`) — immutable
 * launch lineage that survives host death, PID reuse, resume, migration and
 * generation change, and that no caller can restate because only its digest is
 * ever stored. WHETHER that conversation is a manager is decided here, from
 * the durable designation records alone, failing closed on every conflicting,
 * revoked, superseded, unknown or cross-project identity.
 *
 * B+ scope: manager identity is NOT a tool-availability gate. What it decides
 * is the server-derived origin label (manager voice vs attributed agent) and
 * the one gated operation — minting a deployment confirmation. Every session
 * holds the full Viewer MCP surface regardless of what this returns.
 *
 * Deliberately pure over supplied sources so every refusal path is testable
 * without a registry on disk.
 */

/** Registry facts about one conversation, read fresh per decision. */
export interface ManagerConversationFacts {
  /** Terminally replaced by a successor (issue #383). A superseded manager is
      a stale writer by definition and must not come back to life. */
  superseded: boolean;
  /** Whether any generation exists — an identity with no recorded generation
      cannot be attributed to a transcript and is refused. */
  hasGeneration: boolean;
  /** Durable project ownership, when the operator recorded one. */
  project: string | null;
}

export interface ManagerAuthoritySources {
  activeSeats(): readonly OrchestratorSeat[];
  revocations(): readonly OrchestratorRevocation[];
  /** Null when the registry does not know the conversation at all. */
  conversationFacts(conversationId: string): ManagerConversationFacts | null;
  /** Canonical id after migration aliasing; identity must survive migration. */
  resolveAlias(conversationId: string): string;
  /** Resolves every alias in the callback against one stable registry snapshot. */
  withAliases?<T>(read: (resolve: (id: string) => string) => T): T;
}

/** One authorized manager identity, for the tool-policy target directory. */
export interface AuthorizedManagerSeat {
  conversationId: string;
  path: string | null;
  project: string | null;
}

function factsPermit(facts: ManagerConversationFacts | null, seatProject: string | null): boolean {
  if (!facts) return false;
  if (!facts.hasGeneration) return false;
  if (facts.superseded) return false;
  /* Cross-project designation: the seat claims one project, the durable
     ownership record names another. Contradictory evidence authorizes nothing;
     the recovery is an explicit re-designation, not a guess. */
  if (seatProject && facts.project && facts.project !== seatProject) return false;
  return true;
}

/**
 * Every conversation currently entitled to manager authority, resolved fresh
 * per call so a replacement, revocation or supersedence takes effect on the
 * very next tool call without restarting anything.
 *
 * FAIL-CLOSED RULES, in order:
 *  - a conversation named by seats in TWO different projects is conflicting
 *    evidence and gets nothing (neither seat can be trusted to be the one the
 *    operator meant);
 *  - a revocation at an epoch >= the seat's epoch kills the seat — the ABA
 *    guard: a predecessor returning from pause, or a re-adopted transcript,
 *    still points at a revoked epoch, while a deliberate re-designation minted
 *    a strictly newer one;
 *  - registry facts must exist, carry a generation, not be superseded, and not
 *    contradict the seat's project;
 *  - without an active seat, no manager identity resolves.
 */
export function authorizedManagerSeats(sources: ManagerAuthoritySources, callerId?: string): AuthorizedManagerSeat[] {
  const seats = sources.activeSeats().filter(seat => seat.state === "active" && seat.conversationId);
  if (!seats.length) return [];

  const currentClaims = (resolve: (id: string) => string) => {
    const claims = new Map<string, OrchestratorSeat[]>();
    for (const seat of seats) {
      const id = resolve(seat.conversationId!);
      if (callerId !== undefined && callerId !== id) continue;
      claims.set(id, [...(claims.get(id) ?? []), seat]);
    }
    const surviving = new Map<string, OrchestratorSeat>();
    let minEpoch = Infinity;
    for (const [conversationId, group] of claims) {
      const seat = group[0]!;
      if (group.some(other => other.project !== seat.project)) continue;
      surviving.set(conversationId, seat);
      if (seat.seatEpoch < minEpoch) minEpoch = seat.seatEpoch;
    }
    const current: AuthorizedManagerSeat[] = [];
    if (!surviving.size) return current;
    const newest = new Map<string, number>();
    for (const revoked of sources.revocations()) {
      // Even an alias for a current claimant cannot revoke a newer designation.
      if (revoked.seatEpoch < minEpoch) continue;
      const id = resolve(revoked.conversationId);
      if (surviving.has(id)) newest.set(id, Math.max(newest.get(id) ?? 0, revoked.seatEpoch));
    }
    for (const [conversationId, seat] of surviving) {
      if ((newest.get(conversationId) ?? 0) >= seat.seatEpoch) continue;
      current.push({ conversationId, path: seat.path, project: seat.project });
    }
    return current;
  };

  const candidates = sources.withAliases ? sources.withAliases(resolve => {
    const resolved = new Map<string, string>();
    return currentClaims(id => {
      const cached = resolved.get(id);
      if (cached !== undefined) return cached;
      const canonical = resolve(id);
      resolved.set(id, canonical);
      return canonical;
    });
  }) : currentClaims(id => sources.resolveAlias(id));
  return candidates.filter(seat => factsPermit(sources.conversationFacts(seat.conversationId), seat.project));
}

/** The durable facts a rotation chain is read from. */
export interface RotationRecord {
  revocations: readonly OrchestratorRevocation[];
  /** The project's designated seat now, or null. */
  activeSeat(project: string): Pick<OrchestratorSeat, "conversationId"> | null;
  /** Conversations whose seat authority stands revoked. */
  revoked: ReadonlySet<string>;
  resolve?(conversationId: string): string;
}

export interface RotationSuccessor {
  conversationId: string;
  project: string;
}

const ROTATION_CHAIN_LIMIT = 64;

/**
 * The designated seat that inherits a rotated-out seat conversation (16.12).
 *
 * Each revocation names the successor that replaced the seat it ended. The
 * chain is followed from `conversationId`, through every successor a later
 * rotation replaced in turn, until it reaches the conversation that holds the
 * same project's seat now. Only the rotation record moves the chain; nothing
 * a caller supplies does. Null for a conversation no rotation ended, one that
 * holds a seat again, a successor recorded under another project, a successor
 * that neither holds the seat nor was revoked, a cycle, or a chain longer
 * than any real one.
 */
export function rotationSuccessorOf(conversationId: string, record: RotationRecord): RotationSuccessor | null {
  const resolve = record.resolve ?? ((id: string) => id);
  return followRotation(resolve(conversationId), newestRevocations(record.revocations, resolve), record, resolve);
}

/** Every revoked conversation of `seat.project` whose rotation chain ends at
    the seat: the predecessors whose unconfirmed deliveries it inherits. */
export function rotationPredecessorsOf(seat: RotationSuccessor, record: RotationRecord): string[] {
  const resolve = record.resolve ?? ((id: string) => id);
  const target = resolve(seat.conversationId);
  const newest = newestRevocations(record.revocations, resolve);
  const candidates = new Set<string>();
  for (const [id, revocation] of newest) if (revocation.project === seat.project && id !== target) candidates.add(id);
  return [...candidates].filter(id => followRotation(id, newest, record, resolve)?.conversationId === target).sort();
}

function newestRevocations(revocations: readonly OrchestratorRevocation[], resolve: (id: string) => string): Map<string, OrchestratorRevocation> {
  const newest = new Map<string, OrchestratorRevocation>();
  for (const revocation of revocations) {
    const id = resolve(revocation.conversationId);
    const known = newest.get(id);
    if (!known || revocation.seatEpoch > known.seatEpoch) newest.set(id, revocation);
  }
  return newest;
}

function followRotation(start: string, newest: ReadonlyMap<string, OrchestratorRevocation>, record: RotationRecord,
  resolve: (id: string) => string): RotationSuccessor | null {
  if (!record.revoked.has(start)) return null;
  let current = start;
  let project: string | null = null;
  const seen = new Set<string>([start]);
  for (let step = 0; step < ROTATION_CHAIN_LIMIT; step++) {
    const revocation = newest.get(current);
    if (!revocation?.successorConversationId) return null;
    if (project !== null && revocation.project !== project) return null;
    project = revocation.project;
    const next = resolve(revocation.successorConversationId);
    const seat = record.activeSeat(project)?.conversationId;
    if (seat && resolve(seat) === next) return { conversationId: next, project };
    if (seen.has(next) || !record.revoked.has(next)) return null;
    seen.add(next);
    current = next;
  }
  return null;
}

/** The seat a live deputy stands for (docs/design/ghost-seat.md §4). */
export interface DeputyPrincipal {
  project: string;
  seatConversationId: string;
  seatPath: string | null;
  seatEpoch: number;
  deputyConversationId: string;
  askId: string;
}

export interface DeputyPrincipalSources {
  deputies(): readonly OrchestratorDeputy[];
  /** The project's active seat now, or null. */
  activeSeat(project: string): OrchestratorSeat | null;
  revocations(): readonly OrchestratorRevocation[];
  now(): number;
}

/**
 * The seat a deputy conversation speaks for, when and only when:
 *  - a deputy record names the conversation, has not ended and has not expired;
 *  - that record's seat is still the project's active seat AT THE SAME EPOCH, so
 *    a rotation (which always mints a newer epoch) kills every deputy of the
 *    old one, the same ABA rule that keeps a paused predecessor dead;
 *  - no revocation at an epoch >= the seat's names the seat conversation.
 *
 * A deputy is never a seat: nothing here writes, and `authorizedManagerSeats`
 * does not read deputies. The caller folds this answer into attribution.
 */
export function deputyPrincipal(conversationId: string, sources: DeputyPrincipalSources): DeputyPrincipal | null {
  if (!conversationId) return null;
  const now = sources.now();
  for (const deputy of sources.deputies()) {
    if (deputy.deputyConversationId !== conversationId) continue;
    if (deputy.state === "ended" || deputy.endedAt) continue;
    const expires = Date.parse(deputy.expiresAt);
    if (!Number.isFinite(expires) || now >= expires) continue;
    const seat = sources.activeSeat(deputy.project);
    if (!seat || seat.state !== "active" || seat.conversationId !== deputy.seatConversationId) continue;
    if (seat.seatEpoch !== deputy.seatEpoch) continue;
    const revoked = sources.revocations().some((revocation) =>
      revocation.conversationId === deputy.seatConversationId && revocation.seatEpoch >= seat.seatEpoch);
    if (revoked) continue;
    return {
      project: deputy.project,
      seatConversationId: deputy.seatConversationId,
      seatPath: seat.path,
      seatEpoch: seat.seatEpoch,
      deputyConversationId: conversationId,
      askId: deputy.askId,
    };
  }
  return null;
}
