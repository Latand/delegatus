import { conversationIdentity, isArchivedPredecessor } from "@/lib/accounts/identity";
import type { Engine, FileEntry } from "@/lib/types";

import { badgeState, childrenByConversation, currentGenerationChildrenOf, isEngineNativeChild, type SubagentBadgeState } from "./subagentTray";

export type { SubagentBadgeState } from "./subagentTray";

/** Badge display rank: active leads, a silent-but-alive host follows, every
    quiet/dead state trails together — ties break by spawn time. */
function activeRank(state: SubagentBadgeState): number {
  if (state === "running" || state === "live") return 0;
  return state === "silent" ? 1 : 2;
}

export interface SubagentBadge {
  id: string;
  /** The current non-archived generation's transcript path: navigation opens
      exactly this entry instead of re-resolving the id against file order,
      which can land on a stale earlier generation. */
  path: string;
  title: string;
  engine: Engine;
  model: string | null;
  state: SubagentBadgeState;
  avatarSeed: string;
}

function spawnTime(entry: FileEntry): number {
  const started = entry.sessionStartedAt ? Date.parse(entry.sessionStartedAt) : Number.NaN;
  return Number.isFinite(started) ? started : entry.mtime * 1_000;
}

/** When a finished child ended: its turn's own record, else its last write. */
function endTime(entry: FileEntry): number {
  const ended = entry.authoritativeTurn?.terminalAt ? Date.parse(entry.authoritativeTurn.terminalAt) : Number.NaN;
  return Number.isFinite(ended) ? ended : entry.mtime * 1_000;
}

interface StatedChild { entry: FileEntry; state: SubagentBadgeState }

/** Working first, then a silent host, then the rest, each by when it was started. */
function bySpawn(left: StatedChild, right: StatedChild): number {
  return activeRank(left.state) - activeRank(right.state)
    || spawnTime(left.entry) - spawnTime(right.entry)
    || conversationIdentity(left.entry).localeCompare(conversationIdentity(right.entry));
}

/** The same, with the finished newest first and the unavailable after them: a
    long list opens on what ended last instead of hiding it below its edge. */
function byRecentEnd(left: StatedChild, right: StatedChild): number {
  const unavailable = Number(left.state === "dead") - Number(right.state === "dead");
  if (unavailable) return unavailable;
  const ended = left.state === "closed" && right.state === "closed" ? endTime(right.entry) - endTime(left.entry) : 0;
  return ended || bySpawn(left, right);
}

function badgesOf(children: readonly FileEntry[], now: number, order: typeof bySpawn = bySpawn): SubagentBadge[] {
  return children
    .map((entry) => ({ entry, state: badgeState(entry, now) }))
    .sort(order)
    .map(({ entry, state }) => {
      const id = conversationIdentity(entry);
      return {
        id,
        path: entry.path,
        title: entry.title,
        engine: entry.engine,
        model: entry.model,
        state,
        avatarSeed: id,
      };
    });
}

/**
 * Direct spawned children of one stable conversation, ordered for bottom-up
 * display. `exclude` drops any child already placed on another surface — a tray
 * member folded into the parent card must not also enumerate as a promoted
 * badge (issue #142: a card renders in exactly one place). `now` is epoch
 * SECONDS: chip state is a function of transcript freshness, so it moves with
 * the clock and not only with the next scan (issue #669).
 */
export function subagentsOf(
  conversationId: string,
  entries: readonly FileEntry[],
  exclude: ReadonlySet<string> = new Set(),
  now = 0,
): SubagentBadge[] {
  return badgesOf(currentGenerationChildrenOf(conversationId, entries)
    .filter((entry) => !exclude.has(entry.path) && !exclude.has(conversationIdentity(entry))), now);
}

/** One conversation that started subagents with its engine's own tool. */
export interface NativeSubagentFamily {
  /** The parent conversation's identity. */
  id: string;
  /** Its title, or null when its transcript is outside the scan. */
  title: string | null;
  engine: Engine;
  subagents: readonly SubagentBadge[];
}

/**
 * Every conversation of the scan that has engine-native subagents, by its
 * identity. The rows are {@link subagentsOf}'s, narrowed to what the engine
 * itself started and with the finished ones newest first: a worker launched through Delegatus is a conversation with a
 * card of its own and is not one of these.
 */
export function nativeSubagentFamilies(entries: readonly FileEntry[], now = 0): Map<string, NativeSubagentFamily> {
  const children = childrenByConversation(entries, isEngineNativeChild);
  const parents = new Map<string, FileEntry>();
  if (children.size) {
    for (const entry of entries) {
      const id = conversationIdentity(entry);
      if (children.has(id) && (!parents.has(id) || !isArchivedPredecessor(entry))) parents.set(id, entry);
    }
  }
  return new Map([...children].map(([id, list]) => {
    const parent = parents.get(id);
    const subagents = badgesOf(list, now, byRecentEnd);
    return [id, { id, title: parent?.title ?? null, engine: parent?.engine ?? subagents[0]!.engine, subagents }];
  }));
}

/** Whether a subagent is doing something now, by the state its row shows. */
export function subagentIsWorking(state: SubagentBadgeState): boolean {
  return state === "running" || state === "live";
}
