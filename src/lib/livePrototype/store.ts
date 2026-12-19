import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { openAdmitted } from "@/lib/artifact/localFile";
import { stateDir } from "@/lib/configDir";
import { runsElsewhere } from "@/lib/links/linked";
import { canonicalProject } from "@/lib/projects/aliases";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { appendPrototypeRound, prototypePublicationId, withPrototypeState } from "@/lib/prototypeReview/store";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { loadPrototypeTask, mutateTaskPrototypeHistory } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { declaration, declarationSchema, LIVE_ID, LIVE_LIMITS, type Declaration, type LiveInput } from "./input";
import { collectSource, type Manifest, type PrototypeWarning } from "./source";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const revisionNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const metaSchema = z.object({
  prototypeId: z.string().regex(LIVE_ID), taskId: z.string().min(1).max(200), project: z.string().min(1).max(200),
  reviewId: z.string().regex(/^pr_[a-f0-9]{32}$/), revision: revisionNumber, declaration: declarationSchema,
  revisions: z.array(z.object({ revision: revisionNumber, at: z.number(), bytes: z.number().int().nonnegative() })).max(36),
}).strict();
export type LiveMeta = z.infer<typeof metaSchema>;
type Revision = { declaration: Declaration; files: Manifest };
export interface LivePublication {
  prototypeId: string; reviewId: string; revision: number; unchanged?: true; warnings: PrototypeWarning[];
}
type Receipt = { taskId: string; project: string; digest: string; result: LivePublication };
type Eviction = { expired: Array<Pick<LiveMeta, "taskId" | "prototypeId">>; revisions: Array<{ prototypeId: string; revisions: number[] }> };
type Pending = { receiptKey: string; receipt: Receipt; meta: LiveMeta; eviction: Eviction; at: number };
const pendingLimit = 1024 * 1024;

const revisionPath = (directory: string, revision: number) => path.join(directory, `r${revision}`);
const metaPath = (directory: string) => path.join(directory, "meta.json");
const pendingPath = (root: string) => path.join(root, "pending.json");
const receiptPath = (root: string, key: string) => path.join(root, "receipts", `${key}.json`);
const delayOptions = { waitMs: 30_000 };

export async function liveRoot(): Promise<string> {
  const state = stateDir();
  return path.join(await fs.realpath(state), "live-prototypes");
}

export async function readLiveJson(file: string, max: number): Promise<unknown> {
  let handle;
  try {
    handle = await openAdmitted(file);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > max) throw new Error("invalid live prototype metadata size");
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("live prototype metadata changed during read");
    return JSON.parse(buffer.toString("utf8", 0, offset));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally { await handle?.close(); }
}

function boundedJson(value: unknown, limit: number): string {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > limit) throw new PrototypeError("live prototype metadata exceeds its byte limit", 413);
  return data;
}

async function writeJson(file: string, value: unknown, limit: number) {
  const data = boundedJson(value, limit);
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, data, { mode: 0o400, flag: "wx", flush: true });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function readLiveMeta(directory: string): Promise<LiveMeta | null> {
  const value = await readLiveJson(metaPath(directory), LIVE_LIMITS.metadata);
  if (!value) return null;
  const meta = metaSchema.parse(value);
  if (path.basename(directory) !== meta.prototypeId || !meta.revisions.some(r => r.revision === meta.revision))
    throw new Error("live prototype metadata identity disagrees");
  return meta;
}

const manifestLimit = LIVE_LIMITS.files * 1024 + LIVE_LIMITS.metadata;
export async function readLiveRevision(directory: string, revision: number): Promise<Revision | null> {
  return await readLiveJson(path.join(revisionPath(directory, revision), "manifest.json"), manifestLimit) as Revision | null;
}

export const liveAssetPath = (directory: string, revision: number, name: string) => path.join(revisionPath(directory, revision), "files", name);

export function liveTaskExpired(task: BoardTask, now: number): boolean {
  return task.status === "done" && now - Date.parse(task.doneAt ?? task.updatedAt) >= LIVE_LIMITS.lifetime;
}

/** The pending record precedes the task mutation. Only a task row that names
 * the revision can make its metadata and receipt visible after interruption. */
async function finishPending(root: string) {
  const journal = pendingPath(root);
  const pending = await readLiveJson(journal, pendingLimit) as Pending | null;
  if (!pending) return;
  const { meta, receipt, receiptKey } = pending;
  if (!LIVE_ID.test(meta.prototypeId) || !/^[a-f0-9]{64}$/.test(receiptKey)) throw new Error("invalid live prototype publication journal");
  const directory = path.join(root, meta.prototypeId);
  const task = await withPrototypeState(() => loadPrototypeTask(meta.taskId));
  const round = task?.prototypeReviews?.find(round => round.live?.prototypeId === meta.prototypeId && round.live.revision === meta.revision);
  const committed = round || task?.prototypeReviewEvictions?.some(round => round.id === prototypePublicationId(`live:${receiptKey}`));
  if (round) meta.reviewId = receipt.result.reviewId = round.id;
  if (committed) {
    const current = await readLiveMeta(directory);
    if (current?.revision !== meta.revision) await writeJson(metaPath(directory), meta, LIVE_LIMITS.metadata);
    await applyEviction(root, pending.eviction, pending.at);
    await writeJson(receiptPath(root, receiptKey), receipt, 64 * 1024);
  } else {
    await fs.rm(revisionPath(directory, meta.revision), { recursive: true, force: true });
    if (meta.revision === 1) await fs.rmdir(directory).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
  await fs.rm(journal, { force: true });
}

function pinnedRevisions(task: BoardTask | null, id: string): Set<number> {
  return new Set(task?.prototypeReviews?.flatMap(round => round.live?.prototypeId === id && round.decision
    ? [round.decision.liveRevision ?? round.live.revision] : []) ?? []);
}

/** Account for physical hard links if the logical total could exceed the cap.
 * Victims are selected before removing anything, so a full store refuses
 * publication when every remaining file belongs to a protected revision. */
async function planEviction(root: string, next: LiveMeta, staging: string, now: number): Promise<Eviction> {
  const metas = [next];
  const expired: LiveMeta[] = [];
  for (const id of await fs.readdir(root)) {
    if (id === next.prototypeId || !LIVE_ID.test(id)) continue;
    const meta = await readLiveMeta(path.join(root, id));
    if (meta) metas.push(meta);
  }
  const taskIds = [...new Set(metas.map(meta => meta.taskId))];
  const tasks = await withPrototypeState(() => new Map(taskIds.map(id => [id, loadPrototypeTask(id)])));
  const candidates = [] as Array<{ meta: LiveMeta; revision: LiveMeta["revisions"][number]; recent: boolean }>;
  const surviving: LiveMeta[] = [];
  for (const meta of metas) {
    const task = tasks.get(meta.taskId) ?? null;
    if (meta !== next && (!task || liveTaskExpired(task, now))) {
      expired.push(meta);
      continue;
    }
    surviving.push(meta);
    const protectedRevisions = pinnedRevisions(task, meta.prototypeId);
    for (const [at, revision] of meta.revisions.entries()) {
      if (revision.revision !== meta.revision && !protectedRevisions.has(revision.revision))
        candidates.push({ meta, revision, recent: at >= meta.revisions.length - LIVE_LIMITS.revisions });
    }
  }
  candidates.sort((a, b) => a.revision.at - b.revision.at || a.meta.prototypeId.localeCompare(b.meta.prototypeId) || a.revision.revision - b.revision.revision);
  const removed = new Set(candidates.filter(item => !item.recent).map(item => item.revision));
  const logical = surviving.reduce((sum, meta) => sum + meta.revisions.reduce((bytes, revision) => bytes + (removed.has(revision) ? 0 : revision.bytes), 0), 0);
  if (logical > LIVE_LIMITS.storeBytes) {
    const inodes = new Map<string, { bytes: number; refs: number }>();
    const references = new Map<LiveMeta["revisions"][number], Array<{ bytes: number; refs: number }>>();
    let bytes = 0;
    for (const meta of surviving) {
      const directory = path.join(root, meta.prototypeId);
      for (const revision of meta.revisions) {
        if (removed.has(revision)) continue;
        const staged = meta === next && revision.revision === meta.revision;
        const held = staged ? await readLiveJson(path.join(staging, "manifest.json"), manifestLimit) as Revision
          : await readLiveRevision(directory, revision.revision);
        if (!held) throw new Error("retained prototype revision is missing");
        const list = [];
        for (const name of Object.keys(held.files)) {
          const info = await fs.lstat(staged ? path.join(staging, "files", name) : liveAssetPath(directory, revision.revision, name));
          const identity = `${info.dev}:${info.ino}`;
          let inode = inodes.get(identity);
          if (!inode) {
            inode = { bytes: info.size, refs: 0 };
            bytes += info.size;
            inodes.set(identity, inode);
          }
          inode.refs++;
          list.push(inode);
        }
        references.set(revision, list);
      }
    }
    for (const { revision } of candidates) {
      if (bytes <= LIVE_LIMITS.storeBytes) break;
      if (removed.has(revision)) continue;
      removed.add(revision);
      for (const inode of references.get(revision)!) if (--inode.refs === 0) bytes -= inode.bytes;
    }
    if (bytes > LIVE_LIMITS.storeBytes) throw new PrototypeError("live prototype store is full", 409);
  }
  return {
    expired: expired.map(({ taskId, prototypeId }) => ({ taskId, prototypeId })),
    revisions: surviving.flatMap(meta => {
      const revisions = meta.revisions.filter(revision => removed.has(revision)).map(revision => revision.revision);
      return revisions.length ? [{ prototypeId: meta.prototypeId, revisions }] : [];
    }),
  };
}

/** The journal keeps removals retryable if the process stops after the round
 * commits. A fresh task read protects newly decided revisions and reopened tasks. */
async function applyEviction(root: string, eviction: Eviction, now: number) {
  for (const expired of eviction.expired) {
    if (!LIVE_ID.test(expired.prototypeId)) throw new Error("invalid prototype eviction");
    const remove = await withPrototypeState(() => mutateTaskPrototypeHistory(expired.taskId, task => {
      if (!task) return { changed: false, result: true };
      if (!liveTaskExpired(task, now)) return { changed: false, result: false };
      const rounds = task.prototypeReviews?.filter(round => round.live?.prototypeId === expired.prototypeId && !round.mediaRemovedAt) ?? [];
      for (const round of rounds) round.mediaRemovedAt = new Date(now).toISOString();
      return { changed: rounds.length > 0, result: true };
    }, null));
    if (remove) await fs.rm(path.join(root, expired.prototypeId), { recursive: true, force: true });
  }
  for (const item of eviction.revisions) {
    if (!LIVE_ID.test(item.prototypeId)) throw new Error("invalid prototype eviction");
    const place = path.join(root, item.prototypeId);
    const meta = await readLiveMeta(place);
    if (!meta) continue;
    const pinned = pinnedRevisions(await withPrototypeState(() => loadPrototypeTask(meta.taskId)), item.prototypeId);
    const victims = item.revisions.filter(revision => revisionNumber.safeParse(revision).success && revision !== meta.revision && !pinned.has(revision));
    if (!victims.length) continue;
    await writeJson(metaPath(place), { ...meta, revisions: meta.revisions.filter(held => !victims.includes(held.revision)) }, LIVE_LIMITS.metadata);
    for (const victim of victims) await fs.rm(revisionPath(place, victim), { recursive: true, force: true });
  }
}

function readBackTask(taskId: string, project: string, now: number) {
  const task = loadPrototypeTask(taskId);
  if (!task || liveTaskExpired(task, now)) throw new PrototypeError("prototype task no longer retains media", 404);
  if (runsElsewhere(task) || canonicalProject(task.project) !== canonicalProject(project)) throw new PrototypeError("prototype task authority changed", 409);
  return task;
}

type PublicationTarget = { taskId: string; project: string; source: PrototypeReviewRound["source"] };

export async function publishLivePrototype(input: LiveInput, target: PublicationTarget, assertCurrent: () => void,
  now = Date.now(), signal?: AbortSignal): Promise<LivePublication> {
  return withViewerOperation("prototype.publish", async () => {
    const root = await liveRoot();
    await fs.mkdir(root, { mode: 0o700, recursive: true });
    if (await fs.realpath(root) !== root) throw new Error("live prototype store is a link");
    const key = hash(JSON.stringify([target.source.conversationId, input.clientRequestId]));
    const digest = hash(JSON.stringify(input));
    const prototypeId = input.prototypeId ?? `lp_${key.slice(0, 32)}`;
    const directory = path.join(root, prototypeId);
    return withFileTransactionAsync(path.join(root, "publication.lock"), "prototype publication is busy", async () => {
      await fs.mkdir(path.join(root, "receipts"), { mode: 0o700, recursive: true });
      await finishPending(root);
      // A stopped process may leave one uninstalled staging tree.
      for (const name of await fs.readdir(root)) {
        if (/^\.publish-[A-Za-z0-9]+$/.test(name)) await fs.rm(path.join(root, name), { recursive: true, force: true });
      }
      return withFileTransactionAsync(`${directory}.lock`, "prototype publication is busy", async () => {
        const assertTarget = () => {
          signal?.throwIfAborted();
          assertCurrent();
          return readBackTask(target.taskId, target.project, now);
        };
        await withPrototypeState(assertTarget);
        const held = await readLiveJson(receiptPath(root, key), 64 * 1024) as Receipt | null;
        if (held) {
          if (held.digest !== digest || held.taskId !== target.taskId || canonicalProject(held.project) !== canonicalProject(target.project))
            throw new PrototypeError("publication key already belongs to another task or payload", 409);
          await withPrototypeState(assertTarget);
          return held.result;
        }
        const previous = await readLiveMeta(directory);
        if (input.prototypeId && (!previous || previous.taskId !== target.taskId || canonicalProject(previous.project) !== canonicalProject(target.project)))
          throw new PrototypeError("prototype not found on this task", 404);
        if (!input.prototypeId && previous) throw new PrototypeError("prototype publication receipt unavailable", 409);
        const latest = previous && await readLiveRevision(directory, previous.revision);
        if (previous && !latest) throw new Error("latest live prototype revision is missing");
        const declared = declaration(input, latest?.declaration);
        const staging = await fs.mkdtemp(path.join(root, ".publish-"));
        try {
          const { files, warnings } = await withViewerOperation("prototype.copy", () => collectSource(input, path.join(staging, "files"), previous && latest
            ? { directory: path.join(revisionPath(directory, previous.revision), "files"), files: latest.files } : null, signal));
          for (const entry of new Set([declared.entry, ...declared.variants.flatMap(variant => {
            const name = variant.url?.split(/[?#]/, 1)[0];
            return name ? [name] : [];
          }), ...declared.states.flatMap(state => {
            const name = "url" in state ? state.url?.split(/[?#]/, 1)[0] : undefined;
            return name ? [name] : [];
          })])) {
            if (!Object.hasOwn(files, entry)) warnings.push({ file: entry, line: 1, message: "Declared HTML entry is missing." });
          }
          const unchanged = latest && JSON.stringify(latest) === JSON.stringify({ declaration: declared, files });
          const revision = unchanged ? previous!.revision : (previous?.revision ?? 0) + 1;
          const result: LivePublication = { prototypeId, revision, reviewId: previous?.reviewId ?? prototypePublicationId(`live:${key}`), warnings };
          const receipt: Receipt = { taskId: target.taskId, project: target.project, digest, result };
          if (unchanged) {
            await withPrototypeState(assertTarget);
            result.unchanged = true;
            await writeJson(receiptPath(root, key), receipt, 64 * 1024);
            return result;
          }
          const meta: LiveMeta = { prototypeId, taskId: target.taskId, project: target.project,
            reviewId: result.reviewId, revision, declaration: declared, revisions: [...previous?.revisions ?? [],
              { revision, at: now, bytes: Object.values(files).reduce((sum, file) => sum + file.bytes, 0) }] };
          await writeJson(path.join(staging, "manifest.json"), { declaration: declared, files }, manifestLimit);
          boundedJson(metaSchema.parse(meta), LIVE_LIMITS.metadata);
          boundedJson(receipt, 64 * 1024);
          const eviction = await planEviction(root, meta, staging, now);
          // Keep the new directory recoverable before changing its board row.
          await writeJson(pendingPath(root), { receiptKey: key, receipt, meta, eviction, at: now } satisfies Pending, pendingLimit);
          try {
            await fs.mkdir(directory, { mode: 0o700, recursive: true });
            if (await fs.realpath(directory) !== directory) throw new Error("prototype directory is a link");
            await fs.rename(staging, revisionPath(directory, revision));
            const createdAt = new Date(now).toISOString();
            await withPrototypeState(() => mutateTaskPrototypeHistory(target.taskId, task => {
              assertTarget();
              if (!task || runsElsewhere(task) || canonicalProject(task.project) !== canonicalProject(target.project))
                throw new PrototypeError("prototype task authority changed", 409);
              const replace = task.prototypeReviews?.findIndex(round => round.id === previous?.reviewId
                && round.live?.prototypeId === prototypeId && !round.decision && !round.mediaRemovedAt) ?? -1;
              const active = replace < 0 ? undefined : task.prototypeReviews?.[replace];
              const round: PrototypeReviewRound = {
                id: active?.id ?? prototypePublicationId(`live:${key}`), taskId: task.id, project: task.project,
                title: declared.title, createdAt: active?.createdAt ?? createdAt, source: target.source,
                publicationKey: `live:${key}`, inputDigest: digest, live: { prototypeId, revision },
                variants: declared.variants.map(({ number, name, description }) => ({ number, name, description, frames: [], videos: [] })),
                ...(active?.telegramPost ? { telegramPost: active.telegramPost } : revision === 1
                  ? { telegramPost: { key: result.reviewId, state: "pending" as const, at: createdAt } } : {}),
              };
              result.reviewId = round.id;
              appendPrototypeRound(task, round, replace);
              return { changed: true, result: undefined };
            }, createdAt));
          } finally {
            await finishPending(root);
          }
          return result;
        } finally { await fs.rm(staging, { recursive: true, force: true }); }
      }, { ...delayOptions, signal });
    }, { ...delayOptions, signal });
  });
}
