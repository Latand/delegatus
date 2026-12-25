import { AsyncLocalStorage } from "node:async_hooks";
import type { PauseResumeActor } from "@/lib/pauseResumeActor";

/*
 * The standing management grant of the current Legatus seat
 * (docs/design/legatus/authority.md), carried by one call. A grant is live
 * authority: every use asks the stores again, so a rotated seat, a switched
 * off Legatus or a withdrawn member stops the next step of a call already
 * under way.
 */

/** `<change id>.<token>` on a request the MCP server sends for an admitted change. */
export const LEGATUS_CHANGE_HEADER = "x-delegatus-legatus-change";

/** The standing grant is over, or the call reaches past it. */
export class LegatusRefusal extends Error {
  constructor(message: string, readonly code: "legatus_authority_ended" | "legatus_reach" | "legatus_request_conflict" = "legatus_authority_ended") { super(message); }
}

export const LEGATUS_REACH = "That project is outside Legatus's reach on this installation. Nothing was done.";

/** What a grant was admitted for. Any difference later ends it. */
export interface LegatusDesignation {
  conversationId: string;
  project: string;
  seatEpoch: number;
  switchRevision: string;
  /** The member bindings of the seat and of its conversation, serialized. */
  workspace: string;
}
/** The `workspace` of a seat no member binding narrows. */
export const WHOLE_INSTALLATION = JSON.stringify([null, null]);

export interface LegatusExecution {
  designation: LegatusDesignation;
  reason: string;
  /** Refuses once the grant ended, or when the project is outside its reach. */
  assert(project?: string): void;
  /** Refuses once the seat's authority ended, whichever attempt of the call holds its change by now. */
  standing(): void;
  /** Refuses a seat bound to a member: installation settings and accounts are the whole install's. */
  installation(): void;
  /** The change record this call writes, once its effect was admitted. */
  change?: { id: string; token: string; note(value: LegatusChangeNote): void };
}

/** What a writer knows exactly, read under its own lock. */
export interface LegatusChangeNote {
  project?: string | null;
  subject?: import("./legatusSubjects").LegatusSubject;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

/* One store across bundles: a route bundle runs work the MCP bundle admitted. */
const host = globalThis as typeof globalThis & { __delegatusLegatusExecution?: AsyncLocalStorage<LegatusExecution> };
const execution = host.__delegatusLegatusExecution ??= new AsyncLocalStorage<LegatusExecution>();

export const currentLegatusExecution = (): LegatusExecution | undefined => execution.getStore();
export function withLegatusExecution<T>(grant: LegatusExecution, action: () => T): T { return execution.run(grant, action); }
/** Work that outlives the call, such as a controller pass it woke, carries no grant. */
export function outsideLegatusExecution<T>(action: () => T): T { return execution.exit(action); }
/** The last check before an effect outside the stores: a provider call, a running agent. */
export const assertLegatusEffect = (): void => currentLegatusExecution()?.assert();
/** Legatus as the author of what its grant writes, or null when the caller acts for itself. */
export function legatusActor(): Extract<PauseResumeActor, { kind: "agent" }> | null {
  const conversationId = currentLegatusExecution()?.designation.conversationId;
  return conversationId ? { kind: "agent", role: "legatus", conversationId } : null;
}
