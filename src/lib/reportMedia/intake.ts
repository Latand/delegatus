import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { admittedAs, hiddenPathAllowed, inFencedStore, lexicalAllowedRoots, resolveLocal, underRoot } from "@/lib/artifact/localFile";
import type { RuntimeEvent } from "@/lib/runtime/engineHost";
import { terminalVoiceResponse } from "@/lib/runtime/voiceDelivery";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { pictureStamp } from "./lookup";
import { reportCacheRoots } from "./cacheFence";
import { unavailablePicture, type PictureFailure } from "./mention";
import { writtenPicturePaths } from "./paths";

export const REPORT_MEDIA_PER_RECORD = 64;
export interface PictureSnapshot {
  receivedAt: number;
  signal: AbortSignal;
  observed: ReadonlyMap<string, string>;
  digests: ReadonlyMap<string, string>;
  failures?: Map<string, PictureFailure>;
}
export type PictureAdmission = Promise<PictureSnapshot & { fence: string }>;
type Scope = (paths: string[]) => { paths: string[]; fence: string } | undefined;

/**
 * The temp directories a named picture may be copied from, beside the roots
 * the path routes serve: the service's own temp directory and `/tmp`, or the
 * colon-separated list in `LLV_REPORT_MEDIA_TEMP_ROOTS` (empty for none). A
 * stage's own temp directory lies in the stage scratch, which is served.
 */
export function reportMediaTempRoots(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const configured = env.LLV_REPORT_MEDIA_TEMP_ROOTS;
  const roots = configured === undefined ? [os.tmpdir(), "/tmp"] : configured.split(":");
  return [...new Set(roots.map((root) => root.trim()).filter((root) => path.isAbsolute(root)).map((root) => path.resolve(root)).filter((root) => root !== path.parse(root).root))];
}

class Observations extends Map<string, string> {
  failures = new Map<string, PictureFailure>();
}

/** Take descriptor observations before the report lease and the first copy. A later
 * admission must match this observation. Missing paths stay missing. */
export async function observePictures(written: readonly string[], directOnly = false, started = performance.timeOrigin + performance.now()) {
  const roots = lexicalAllowedRoots();
  const temp = directOnly ? [] : reportMediaTempRoots();
  const observed = new Observations();
  const caches = reportCacheRoots().catch(() => null);
  await Promise.all([...new Set(written.map(resolveLocal))].slice(0, REPORT_MEDIA_PER_RECORD).map(async file => {
    if (!hiddenPathAllowed(file, roots, temp) || inFencedStore(file, roots.fenced)
      || (!admittedAs(file, roots) && !temp.some(root => underRoot(file, root)))) return;
    // Bracket the file observation with directory identity. A rename can
    // leave the child timestamps unchanged. Even a match only authorizes
    // an observation, never a build or event identity.
    const parent = path.dirname(file);
    const before = await fs.lstat(parent).catch(() => undefined);
    const stat = await fs.lstat(file).catch(() => undefined);
    if (!stat) { observed.failures.set(file, "unavailable-missing"); return; }
    const after = await fs.lstat(parent).catch(() => undefined);
    if (!before?.isDirectory() || !after?.isDirectory() || before.dev !== after.dev || before.ino !== after.ino
      || stat.ctimeMs > started) { observed.failures.set(file, "unavailable-changed"); return; }
    const excluded = await caches;
    const resolved = await fs.realpath(file).catch(() => null);
    if (!excluded || !resolved || inFencedStore(file, excluded) || inFencedStore(resolved, excluded)) {
      observed.failures.set(file, "unavailable-unbound");
      return;
    }
    if (stat.isFile() && stat.nlink === 1) observed.set(file, pictureStamp(stat));
    else observed.failures.set(file, "unavailable-unbound");
  }));
  return observed;
}

/** Start the observation in the producer's turn. A later consumer may
 * discard this binding. It must never extend it with a new path or digest. */
export function pinPictures(paths: readonly string[], receivedAt: number,
  options: { authorized?: () => boolean; signal?: AbortSignal; initial?: Promise<ReadonlyMap<string, string>> } = {}): Promise<PictureSnapshot> {
  const { authorized, initial, signal = AbortSignal.timeout(10_000) } = options;
  const failures = new Map<string, PictureFailure>();
  const empty = { failures, observed: new Map<string, string>(), digests: new Map<string, string>(), receivedAt, signal };
  if (!paths.length || signal.aborted) return Promise.resolve(empty);
  let stop: () => void;
  const expired = new Promise<PictureSnapshot>(resolve => {
    stop = () => resolve(empty);
    signal.addEventListener("abort", stop, { once: true });
  });
  const read = withViewerOperation("media.chat", async () => {
    const observed = await (initial ?? observePictures(paths, !!authorized, receivedAt));
    if (observed instanceof Observations) for (const [file, reason] of observed.failures) failures.set(file, reason);
    if (!observed.size || signal.aborted) return empty;
    const { pictureDigests } = await import("./store");
    if (authorized && !authorized()) return empty;
    const digests = await pictureDigests(paths, observed, !!authorized, signal);
    for (const file of observed.keys()) if (!digests.has(file)) failures.set(file, "unavailable-changed");
    return authorized && !authorized() ? empty : { observed, digests, receivedAt, signal, failures };
  }).catch(error => {
    const reason = unavailablePicture(signal.aborted ? signal.reason : error);
    for (const path of paths.slice(0, REPORT_MEDIA_PER_RECORD)) {
      const file = resolveLocal(path);
      if (!failures.has(file)) failures.set(file, reason);
    }
    return empty;
  });
  return Promise.race([read, expired]).finally(() => signal.removeEventListener("abort", stop!));
}

export function picturePaths(conversation: string, payload: Record<string, unknown>) {
  if (conversation !== payload.conversationId || payload.phase !== "completed") return [];
  const item = payload.item as Record<string, unknown> | undefined;
  if (item?.type === "userMessage" || item?.role === "user" || (item?.message as { role?: string } | undefined)?.role === "user") return [];
  if (item?.type === "acpPictures" && Array.isArray(item.paths))
    return writtenPicturePaths(item.paths.slice(0, REPORT_MEDIA_PER_RECORD).filter((value): value is string => typeof value === "string"));
  // The voice stream may already have consumed the prefix. The safe
  // completed item still owns both that prefix and its remaining suffix.
  const text = item?.type === "imageView" && typeof item.path === "string" ? item.path
    : item?.type === "agentMessage" && item.content
      ? terminalVoiceResponse({ ...item, text: "" }, "picture")?.text || terminalVoiceResponse(item, "picture")?.text
      : terminalVoiceResponse(item, "picture")?.text;
  return text && text.includes("/") ? writtenPicturePaths([text]) : [];
}

/** The host owns the event until it leaves the bounded event window and
 * its subscribers. Keep descriptor identities out of serialized engine data.
 * A cold event without a pin is eligible for exact-copy recovery only.
 * Only an attached consumer can admit a read under its current authority. */
export const HOST_PICTURE_LIMIT = 64;
type Pin = { event: WeakRef<RuntimeEvent>; snapshot: PictureAdmission; release: () => void };
const scopes = new WeakMap<object, { select: Scope; pending: Map<number, Pin>; expired: WeakSet<RuntimeEvent> }>();

export function watchChatPictures(host: object, select: Scope) {
  const watcher = { select, pending: new Map<number, Pin>(), expired: new WeakSet<RuntimeEvent>() };
  scopes.set(host, watcher);
  return () => {
    for (const pin of watcher.pending.values()) pin.release();
    watcher.pending.clear();
    if (scopes.get(host) === watcher) scopes.delete(host);
  };
}

export function pinChatEvent(event: RuntimeEvent, host: object) {
  if (event.kind !== "item" || event.phase !== "completed") return;
  const watcher = scopes.get(host);
  // Overload has exactly the cold event's read-only recovery semantics.
  if (!watcher || watcher.pending.has(event.seq) || watcher.pending.size >= HOST_PICTURE_LIMIT) return;
  const received = performance.timeOrigin + performance.now();
  try {
    const paths = picturePaths("", { conversationId: "", phase: event.phase, item: event.item });
    if (!paths.length) return;
    const scope = watcher.select(paths);
    if (!scope) return;
    const signal = AbortSignal.timeout(10_000);
    const authorized = () => scopes.get(host) === watcher && watcher.select(paths)?.fence === scope.fence;
    const snapshot = pinPictures(scope.paths, received, { authorized, signal }).then(pin => ({ ...pin, fence: scope.fence }));
    const seq = event.seq;
    const expire = () => {
      if (watcher.pending.get(seq) !== held) return;
      watcher.pending.delete(seq);
      const expired = held.event.deref();
      if (expired) watcher.expired.add(expired);
    };
    const held: Pin = { event: new WeakRef(event), snapshot, release: () => signal.removeEventListener("abort", expire) };
    watcher.pending.set(seq, held);
    signal.addEventListener("abort", expire, { once: true });
  } catch { /* No pin means no new intake. */ }
}

export function chatAdmission(event: RuntimeEvent, host: object) {
  const watcher = scopes.get(host);
  if (watcher?.expired.has(event)) return Promise.resolve({
    observed: new Map<string, string>(), digests: new Map<string, string>(), receivedAt: 0, fence: "",
    signal: AbortSignal.abort(new DOMException("picture expired", "TimeoutError")),
  });
  const pending = watcher?.pending;
  const pin = pending?.get(event.seq);
  if (!pin || pin.event.deref() !== event) return null;
  pin.release();
  pending?.delete(event.seq);
  return pin.snapshot;
}
