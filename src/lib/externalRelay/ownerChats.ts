import { createHash } from "node:crypto";
import type { PairedRelay } from "./store";

/*
 * The owner's chat directory (docs/design/clone-telegram-hands.md §2.2, D1a).
 * A group the destination target reads keeps its numeric id as its handle, so
 * `groups` and `messages` callers see no change. A group that only another
 * enabled target of the same owner's pairing reads carries that target in its
 * handle, `group:<target>:<id>`, so `messages` and `media` reach it after a
 * restart without a second directory call. Agents copy handles; they never
 * build one.
 */
export const OWNER_CHAT_KINDS = ["group", "business", "clone_private"] as const;
export type OwnerChatKind = typeof OWNER_CHAT_KINDS[number];
const groupId = /^-[1-9][0-9]{0,18}$/;
const qualifiedGroup = /^group:([A-Za-z0-9_-]{1,64}):(-[1-9][0-9]{0,18})$/;
/** Every handle a group can carry: the numeric id or the target-qualified form. */
export const ownerGroupHandlePattern = /^(?:-[1-9][0-9]{0,18}|group:[A-Za-z0-9_-]{1,64}:-[1-9][0-9]{0,18})$/;

export interface OwnerGroupHandle { chatId: string; targetId: string | null }
export function parseOwnerGroupHandle(handle: string): OwnerGroupHandle | null {
  if (groupId.test(handle)) return { chatId: handle, targetId: null };
  const match = qualifiedGroup.exec(handle);
  return match ? { chatId: match[2]!, targetId: match[1]! } : null;
}

export interface OwnerHistorySource { relay: PairedRelay; targetId: string; name: string; destination: boolean }
type Destination = { relay: PairedRelay; targetId: string };

const sameOwner = (a: PairedRelay, b: PairedRelay) => a.owner.namespace === b.owner.namespace && a.owner.id === b.owner.id;

/** Every enabled target of an unpaused pairing with the destination's service and owner; the destination first. */
export function ownerHistorySources(relays: readonly PairedRelay[], destination: Destination): OwnerHistorySource[] {
  const name = destination.relay.targets.find(target => target.id === destination.targetId)?.name ?? destination.targetId;
  const sources: OwnerHistorySource[] = [{ relay: destination.relay, targetId: destination.targetId, name, destination: true }];
  for (const relay of relays) {
    if (relay.paused || relay.origin !== destination.relay.origin || !sameOwner(relay, destination.relay)) continue;
    for (const target of relay.targets) {
      if (!target.enabled || sources.some(source => source.targetId === target.id)) continue;
      sources.push({ relay, targetId: target.id, name: target.name, destination: false });
    }
  }
  return sources;
}

export function ownerGroupHandle(source: Pick<OwnerHistorySource, "targetId" | "destination">, chatId: string): string {
  return source.destination ? chatId : `group:${source.targetId}:${chatId}`;
}

/** A short, stable reference to a target inside a continuation cursor, which has a 400-character budget. */
export function ownerTargetTag(targetId: string): string {
  return createHash("sha256").update(targetId).digest("hex").slice(0, 8);
}

/** The source a handle reads through, or null when its target is no longer an enabled target of the owner's pairing. */
export function resolveOwnerGroupSource(relays: readonly PairedRelay[], destination: Destination, handle: OwnerGroupHandle) {
  const sources = ownerHistorySources(relays, destination);
  const source = handle.targetId === null ? sources[0]! : sources.find(candidate => candidate.targetId === handle.targetId);
  return source ? { ...source, chatId: handle.chatId, handle: ownerGroupHandle(source, handle.chatId) } : null;
}

export function resolveOwnerTargetTag(relays: readonly PairedRelay[], destination: Destination, tag: string) {
  return ownerHistorySources(relays, destination).find(source => !source.destination && ownerTargetTag(source.targetId) === tag) ?? null;
}
