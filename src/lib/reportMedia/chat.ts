import path from "node:path";
import { statePath } from "@/lib/configDir";
import { laneId } from "@/lib/artifact/materialSource";
import type { AgentRegistry, DurableConversationMembership } from "@/lib/agent/registry";
import type { Pipeline } from "@/lib/pipelines/types";
import { picturePaths, type PictureAdmission } from "./intake";
import { pictureItemId } from "./paths";
import { chatMention, materialOutcome, pictureOutcome, unavailablePicture, type PictureFailure } from "./mention";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { pictureAddress } from "./address";
import { resolveLocal } from "@/lib/artifact/localFile";

/** Only a live stage can capture chat images, inside its own checkout or
 * managed evidence. Never take the owner from a path or a message label. */
export function chatPictures(conversation: string, payload: Record<string, unknown>,
  memberships: () => readonly Pick<DurableConversationMembership, "containerId" | "stageId" | "round">[],
  lookup: (id: string) => Pipeline | null) {
  return ownedPictures(conversation, picturePaths(conversation, payload), memberships, lookup);
}

function ownedPictures(conversation: string, paths: readonly string[],
  memberships: () => readonly Pick<DurableConversationMembership, "containerId" | "stageId" | "round">[],
  lookup: (id: string) => Pipeline | null) {
  if (!paths.length) return;
  const owners = memberships();
  const owner = owners[0];
  if (owners.length !== 1 || !owner?.stageId || !owner.round || !laneId.test(owner.containerId)) return;
  const lane = lookup(owner.containerId);
  if (!lane || lane.id !== owner.containerId || lane.closedAt) return;
  const attempt = lane.runs.find(run => run.stageId === owner.stageId)?.attempts.find(row => row.n === owner.round);
  if (!attempt || attempt.suspension || attempt.historical || attempt.state !== "running" || attempt.conversationId !== conversation || attempt.completedAt) return;
  const roots = [lane.worktreeDir, statePath("evidence", lane.id)];
  const owned = paths.filter(candidate => path.resolve(candidate) === candidate && roots.some(root => candidate.startsWith(root + path.sep)));
  if (owned.length) return { lane: lane.id, paths: owned };
}

export function chatPictureScope(conversation: string, paths: readonly string[],
  registry: Pick<AgentRegistry, "conversationMemberships">, lookup: (id: string) => Pipeline | null, ownsHost: () => boolean) {
  if (!ownsHost()) return;
  const owners = registry.conversationMemberships(conversation as `conversation_${string}`)
    .filter(row => row.kind === "pipeline" && row.conversationId === conversation);
  const owner = owners[0];
  if (owners.length !== 1 || !owner) return;
  const lane = lookup(owner.containerId);
  if (!lane) return;
  const pictures = ownedPictures(conversation, paths, () => owners, () => lane);
  if (!pictures) return;
  const attempt = lane.runs.find(run => run.stageId === owner.stageId)?.attempts.find(row => row.n === owner.round);
  if (!attempt?.launchId || lane.state !== "running") return;
  return { paths: pictures.paths, lane: pictures.lane, fence: JSON.stringify([owner.containerId, owner.stageId, owner.round, owner.createdAt, lane.createdAt,
    lane.project, lane.worktreeDir, attempt.launchId, attempt.startedAt, pictures.paths]) };
}

export async function keepChatPictures(conversation: string, payload: Record<string, unknown>,
  registry: Pick<AgentRegistry, "conversationMemberships">, lookup: (id: string) => Pipeline | null,
  ownsHost: () => boolean,
  options: { admission?: PictureAdmission | null; commitAsOwner?: (publish: () => void) => Promise<void>; replay?: boolean; signal?: AbortSignal;
    failures?: Map<string, PictureFailure>; published?: (saved: string[]) => void } = {}) {
  const receivedAt = performance.timeOrigin + performance.now();
  if (!conversation.startsWith("conversation_") || payload.phase !== "completed") return;
  const item = payload.item as Record<string, unknown> | undefined;
  const id = pictureItemId(item);
  if (!id) return;
  const paths = picturePaths(conversation, payload);
  if (!paths.length) return;
  const mention = chatMention(conversation, id);
  if (options.replay || options.admission === null) {
    // The durable selector wins over any new contents at the old path.
    const { keepWrittenPictures } = await import("./store");
    const saved = await keepWrittenPictures(paths, { mention, replay: true, signal: options.signal, failures: options.failures });
    if (saved.length || !ownsHost() || options.admission === null) return saved;
  }
  const select = () => chatPictureScope(conversation, paths, registry, lookup, ownsHost);
  const initial = select();
  if (!initial) {
    for (const file of paths) options.failures?.set(resolveLocal(file), "unavailable-owner");
    return [];
  }
  for (const file of paths) if (!initial.paths.includes(file)) options.failures?.set(resolveLocal(file), "unavailable-owner");
  const { keepWrittenPictures } = await import("./store");
  const stillOwned = () => select()?.fence === initial.fence;
  if (!stillOwned()) throw new Error("chat picture owner changed");
  // A reloaded host event carries no in-process observation. A missing
  // pin from a production host took the read-only path above.
  const pin = await options.admission;
  pin?.signal.throwIfAborted();
  if (pin && (pin.fence !== initial.fence || !stillOwned())) throw new Error("chat picture owner changed");
  if (pin?.failures) for (const [file, reason] of pin.failures) options.failures?.set(file, reason);
  const observed = pin?.observed;
  const selected = options.replay && !observed ? initial.paths.filter(pictureAddress) : initial.paths;
  if (!selected.length) return [];
  return withViewerOperation("media.chat", () => keepWrittenPictures(selected, {
    observed, digests: pin?.digests, receivedAt: pin?.receivedAt ?? receivedAt, suppressSource: options.replay && !observed,
    signal: options.signal && pin ? AbortSignal.any([options.signal, pin.signal]) : pin?.signal ?? options.signal,
    failures: options.failures, published: options.published,
    lane: initial.lane, directOnly: true, mention, stillOwned, commitAsOwner: options.commitAsOwner,
  }));
}

/** The item journal is the fallback durable store. A failed media write
 * must leave a reason in the very append that advances its producer cursor.
 * Never send paths, errors or local process identities to that journal. */
export async function chatPictureOutcome(...args: Parameters<typeof keepChatPictures>) {
  const [conversation, payload, registry, lookup, owns, options] = args;
  const item = payload.item as Record<string, unknown> | undefined;
  const id = pictureItemId(item);
  if (payload.phase === "completed" && payload.conversationId === conversation && item?.type === "acpPictureUnavailable")
    return "unavailable-unbound";
  let paths: string[];
  try { paths = picturePaths(conversation, payload); }
  catch { return "unavailable-unbound"; }
  if (!paths.length) return;
  if (!id) return "unavailable-unbound";
  const mention = chatMention(conversation, id);
  const failures = new Map<string, PictureFailure>();
  let published: string[] | undefined;
  const signal = AbortSignal.timeout(10_000);
  let stop: () => void;
  const expired = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    if (!conversation.startsWith("conversation_")) return;
    if (!options?.replay && !registry.conversationMemberships(conversation as `conversation_${string}`)
      .some(row => row.kind === "pipeline" && row.conversationId === conversation)) return;
    const saved = await Promise.race([expired, keepChatPictures(conversation, payload, registry, lookup, owns, {
      ...options, signal, failures, published: paths => { published = paths; },
    })]);
    return pictureOutcome(mention, paths.map(resolveLocal), saved ?? [], failures);
  } catch (error) {
    return pictureOutcome(mention, paths.map(resolveLocal), published ?? [], failures,
      published ? "unavailable-missing" : unavailablePicture(signal.aborted ? signal.reason : error));
  } finally { signal.removeEventListener("abort", stop!); }
}

/** A single bounded, non-path field on the existing journal envelope. */
export function pictureCorrelation(outcome: string) {
  if (!materialOutcome.test(outcome)) throw new Error("invalid material outcome");
  return "material:" + outcome;
}
