import type { AccountProjectOverride } from "./accountOverrides";
import { conversationProjectKey } from "./conversationProject";
import {
  allowedAccountIdsForProject,
  projectsForAccount,
  type AccountProjectBinding,
  type BindingEngine,
} from "./projectBindings";

/** An account as both directions of the relation render it: id plus label. */
export interface BoundAccount {
  accountId: string;
  label: string;
}

/**
 * The project side of #1279's relation, for one engine: which accounts the
 * project may use, and which of them are carrying its work right now.
 *
 * `restricted: false` is the unbound case, and it reports the full account list
 * as allowed rather than an empty one — a project nobody configured may use
 * every account, and the interface has to say that instead of looking fenced.
 */
export interface ProjectEngineAccounts {
  engine: BindingEngine;
  restricted: boolean;
  allowed: BoundAccount[];
  carrying: BoundAccount[];
  /** Accounts a person or an agent deliberately chose from outside the pool,
      newest first, with who chose and when. The pool is a default for what the
      Viewer picks on its own; a choice that reached past it is shown here
      rather than hidden, so an account carrying work it is not bound to reads
      as somebody's decision instead of a fence that stopped holding. */
  outsidePool: OutsidePoolChoice[];
}

export interface OutsidePoolChoice extends BoundAccount {
  at: string;
  actor: "operator" | "agent";
}

/** A live conversation, reduced to what deciding "carrying" needs. */
export interface CarrierConversation {
  engine: BindingEngine;
  project: string | null;
  accountId: string | null;
  busy: boolean;
  conversationId?: string;
}

/** A registered conversation, reduced to what the carrier projection reads. */
export interface CarrierSource {
  engine: BindingEngine;
  busy: boolean;
  conversationId?: string;
  accountId: string | null;
  ownership: { project?: string | null } | null | undefined;
  launchProfile: { project?: string | null; cwd?: string | null } | null | undefined;
  /** Transcript path, read only to recover an adopted conversation's cwd. */
  path: string;
}

/**
 * Registered conversations reduced to carriers, keyed to their project by the
 * same resolution the fence uses.
 *
 * `projectForTranscript` is the fallback, and it is here for the reason it is
 * at every fence seam: an ADOPTED conversation carries an EMPTY launch profile
 * — no project, no cwd — so a resolution reading only ownership and profile
 * answers null for it, and the account actually carrying the project's work
 * would silently never be marked. The display side has to resolve a project as
 * carefully as the refusal side does, or it under-reports exactly the sessions
 * an operator opens this strip to understand.
 *
 * Only a BUSY conversation is work, so those are the only ones whose project is
 * resolved at all — the fallback reads a transcript head, and paying that per
 * open turn instead of per known conversation is what keeps this cheap on a
 * registry with a long history. A busy one with no recorded account carries no
 * account, and stays in the list because it is still work ({@link engineIdle}).
 */
export function carrierConversations(
  sources: readonly CarrierSource[],
  projectForTranscript: (transcript: string) => string | null,
): CarrierConversation[] {
  return sources.flatMap((source) => {
    if (!source.busy) return [];
    return [{
      engine: source.engine,
      project: conversationProjectKey(source.ownership, source.launchProfile, {
        /* A getter, so conversationProjectKey's own ordering decides whether the
           read happens at all: a conversation that names its project never
           reaches the transcript. */
        get project() { return projectForTranscript(source.path); },
      }),
      accountId: source.accountId,
      busy: true,
      ...(source.conversationId ? { conversationId: source.conversationId } : {}),
    }];
  });
}

/** Accounts with an open turn on this project's work, in id order. */
export function carryingAccountIds(
  conversations: readonly CarrierConversation[],
  project: string,
  engine: BindingEngine,
): string[] {
  return [...new Set(conversations
    .filter((conversation) => conversation.busy
      && conversation.engine === engine
      && conversation.project === project
      && conversation.accountId !== null)
    .map((conversation) => conversation.accountId!))].sort();
}

/**
 * Whether the server knows that no conversation of this engine is at work in
 * the project. An open turn whose account is not recorded is work, and one
 * whose project could not be resolved may be this project's.
 */
export function engineIdle(
  conversations: readonly CarrierConversation[],
  project: string,
  engine: BindingEngine,
): boolean {
  return !conversations.some((conversation) => conversation.busy
    && conversation.engine === engine
    && (conversation.project === project || conversation.project === null));
}

/** How a named account came to carry a turn that is open right now. */
export interface NamedCarrier {
  accountId: string;
  at: string;
  actor: "operator" | "agent";
  /** The account was named at the launch, or the running work was moved to it. */
  how: "launch" | "move";
}

/**
 * The accounts whose open turn somebody put there by name, one row each with
 * the latest such choice. A recorded choice counts only while the conversation
 * it was made for is the one working on that account: an old choice says
 * nothing about today's work.
 */
export function namedCarriers(
  conversations: readonly CarrierConversation[],
  project: string,
  engine: BindingEngine,
  overrides: readonly AccountProjectOverride[],
): NamedCarrier[] {
  const latest = new Map<string, NamedCarrier>();
  for (const conversation of conversations) {
    const { accountId, conversationId } = conversation;
    if (!conversation.busy || conversation.engine !== engine || conversation.project !== project || !accountId || !conversationId) continue;
    for (const override of overrides) {
      if (override.engine !== engine || override.accountId !== accountId || override.conversationId !== conversationId) continue;
      if ((latest.get(accountId)?.at ?? "") >= override.at) continue;
      latest.set(accountId, { accountId, at: override.at, actor: override.actor, how: override.via === "launch" ? "launch" : "move" });
    }
  }
  return [...latest.values()].sort((left, right) => left.accountId.localeCompare(right.accountId));
}

export function projectEngineAccounts(
  project: string,
  engine: BindingEngine,
  accounts: readonly BoundAccount[],
  bindings: readonly AccountProjectBinding[],
  carriers: readonly string[],
  overrides: readonly AccountProjectOverride[] = [],
): ProjectEngineAccounts {
  const allowedIds = allowedAccountIdsForProject(project, engine, bindings);
  const labels = new Map(accounts.map((account) => [account.accountId, account.label] as const));
  const named = (accountId: string): BoundAccount => ({ accountId, label: labels.get(accountId) ?? accountId });
  /* One row per account, carrying the most recent choice of it: repeating the
     same switch is one fact about that account, not a list the strip grows by. */
  const latestChoice = new Map<string, OutsidePoolChoice>();
  /* A project with no binding for this engine has no pool to be outside of,
     and an account bound since the choice was made is inside it now. Either
     row would claim a boundary that is not there. */
  const pool = allowedIds;
  if (pool !== null) {
    for (const override of overrides) {
      if (override.engine !== engine || override.project !== project || pool.includes(override.accountId)) continue;
      const existing = latestChoice.get(override.accountId);
      if (!existing || existing.at < override.at) {
        latestChoice.set(override.accountId, { ...named(override.accountId), at: override.at, actor: override.actor });
      }
    }
  }
  return {
    engine,
    outsidePool: [...latestChoice.values()].sort((left, right) =>
      right.at.localeCompare(left.at) || left.accountId.localeCompare(right.accountId)),
    restricted: allowedIds !== null,
    /* A bound account the catalog no longer holds still appears, under its own
       id: the binding is what the project is fenced to, and hiding a row the
       fence is still enforcing would make an unrunnable project look open. */
    allowed: allowedIds === null ? accounts.map((account) => named(account.accountId)) : allowedIds.map(named),
    carrying: carriers.map(named),
  };
}

/** The accounts side of the same relation: the projects one account is bound to. */
export function accountProjectRows(
  engine: BindingEngine,
  accountId: string,
  bindings: readonly AccountProjectBinding[],
  displayNames: Readonly<Record<string, string>> = {},
): { project: string; displayName: string }[] {
  return projectsForAccount(engine, accountId, bindings)
    .map((project) => ({ project, displayName: displayNames[project] ?? project }));
}
