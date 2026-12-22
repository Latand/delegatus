import { hasBoundPicture, reportRecord, reportSideKey, requiresTask } from "@/lib/reportMedia/lookup";
import { authorizedBody, watchMediaAccess } from "@/lib/reportMedia/streamAccess";
import { doneItem } from "./store";
import { validPictureQuery } from "@/lib/reportMedia/address";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { statePath } from "@/lib/configDir";
import { verifiedWindow } from "@/lib/artifact/verifiedWindow";
import { captureId, retainedSource, type MaterialReceipt } from "@/lib/artifact/materialWitness";
import { MATERIAL_HEADER, type MaterialSource } from "@/lib/artifact/materialSource";
import { reachForMaterials } from "@/lib/artifact/materialGit";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { openAdmitted } from "@/lib/artifact/localFile";
import { mediaFilename, sniffPrototype } from "@/lib/prototypeReview/copy";
import type { PrototypeMedia } from "@/lib/prototypeReview/types";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { refuseAnonymous, teamActor } from "@/lib/team";
import type { DoneFrame, DoneItemV1 } from "./types";

/** This owner retains at most 128 pairs / 64 MiB, oldest capture first.
 * A single in-flight copy adds at most two 4 MiB images. No lane owns these files.
 * The bounded manifest is persisted; restarts neither reset the cap nor re-admit
 * an evicted URL. Acknowledgement undo may reuse a copy until retention removes it.
 */
export const DONE_MEDIA_ITEMS = 128;
export const DONE_MEDIA_BYTES = 64 * 1024 * 1024;
export const doneMediaRoot = () => statePath("done-media");
type Side = "before" | "after";
interface SideAccess {
  project: string | null;
  report?: { path: string; mention?: string; key: string };
}
interface Entry { access?: Partial<Record<Side, SideAccess>>; afterKey?: string; beforeKey?: string; afterWitness?: MaterialReceipt; beforeWitness?: MaterialReceipt; owner: string; directory: string; frame: DoneFrame; media: PrototypeMedia[]; at: number }
type SideCopy = PrototypeMedia & { expectedKey?: string; access?: SideAccess };
export type DoneFrameCopy = (src: string, staging: string, capture?: string) => Promise<SideCopy | null>;
const directoryOf = (owner: string) => crypto.createHash("sha256").update(owner).digest("hex");
export const storedDoneFrame = (frame: DoneFrame) => frame.unavailable || frame.src.startsWith("/api/image?done=");
function binding(source: MaterialSource, witness?: MaterialReceipt, access?: SideAccess, owner?: string, side?: Side) {
  const proof = witness && source.kind === "checkout" ? [source, captureId(witness)] : source;
  const value = access ? [owner, side, access, proof] : proof;
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
const url = (owner: string, media: SideCopy, side: "before" | "after", source?: MaterialSource, witness?: MaterialReceipt) =>
  `/api/image?${new URLSearchParams({ done: owner, media: media.id, ...(source ? { side, binding: binding(source, witness, media.access, owner, side) } : {}) })}`;

async function index(): Promise<Entry[]> {
  try {
    const file = await openAdmitted(path.join(await fs.realpath(doneMediaRoot()), "index.json"));
    try {
      if ((await file.stat()).size > 256 * 1024) throw new Error("done media manifest exceeds its bound");
      const rows: Entry[] = JSON.parse(await file.readFile("utf8"));
      if (!Array.isArray(rows) || rows.length > DONE_MEDIA_ITEMS || rows.some(row => !row || typeof row.owner !== "string" || row.directory !== directoryOf(row.owner)
        || !Number.isFinite(row.at) || !Array.isArray(row.media) || row.media.length < 1 || row.media.length > 2
        || row.media.some(media => !media.mime.startsWith("image/") || !Number.isInteger(media.bytes) || media.bytes < 1 || media.bytes > 4 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(media.id)))) throw new Error("invalid done media manifest");
      if (rows.reduce((total,row)=>total+row.media.reduce((n,m)=>n+m.bytes,0),0)>DONE_MEDIA_BYTES) throw new Error("done media exceeds the byte bound");
      return rows;
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
async function save(rows: Entry[]): Promise<void> {
  const next = path.join(doneMediaRoot(), "index.next");
  await fs.rm(next,{force:true});
  const content = JSON.stringify(rows);
  if (Buffer.byteLength(content) > 256 * 1024) throw new Error("done media manifest exceeds its bound");
  await fs.writeFile(next, content, { flag:"wx", mode: 0o600, flush: true });
  await fs.rename(next, path.join(doneMediaRoot(), "index.json"));
}
/** Under the owner lock, remove only this store's named copies and staging.
 * Also recover a crash between manifest commit and orphan removal. */
async function clean(rows: Entry[]): Promise<void> {
  const live = new Set(rows.map(row => row.directory));
  const byDirectory = new Map(rows.map(row => [row.directory, new Set(row.media.map(mediaFilename))] as const));
  for (const entry of await fs.readdir(doneMediaRoot(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^(?:[a-f0-9]{64}|\.copy-[A-Za-z0-9]+)$/.test(entry.name)) continue;
    if (!live.has(entry.name)) {
      await fs.rm(path.join(doneMediaRoot(), entry.name), { recursive: true, force: true });
      continue;
    }
    const allowed = byDirectory.get(entry.name)!;
    for (const file of await fs.readdir(path.join(doneMediaRoot(), entry.name))) {
      if (/^[a-f0-9]{64}\.(?:png|jpg|webp|gif|mp4|webm)$/.test(file) && !allowed.has(file)) await fs.unlink(path.join(doneMediaRoot(), entry.name, file));
    }
  }
}
async function owned<T>(work: () => Promise<T>): Promise<T> {
  await fs.mkdir(doneMediaRoot(), { recursive: true, mode: 0o700 });
  return withViewerOperation("done.media", () => withFileTransaction(path.join(doneMediaRoot(), "owner.lock"), "done media is busy", work));
}
// Only the manifest reader can validate a cached side's private witness.
function publicFrame(frame: DoneFrame): DoneFrame {
  const clean = { ...frame };
  if (clean.source?.kind === "checkout") delete clean.source;
  if (clean.beforeSource?.kind === "checkout") delete clean.beforeSource;
  return clean;
}

export async function preserveDoneFrame(owner: string, frame: DoneFrame, copy: DoneFrameCopy, now: number, replaceProvisional = false, expectedPreviousSrc?: string): Promise<DoneFrame> {
  if (storedDoneFrame(frame)) return publicFrame(frame);
  return owned(async () => {
    const rows = await index();
    await clean(rows);
    const held = rows.find(row => row.owner === owner);
    if (held && (!replaceProvisional || now <= held.at || (expectedPreviousSrc !== undefined && held.frame.src !== expectedPreviousSrc))) return publicFrame(held.frame);
    const staging = await fs.mkdtemp(path.join(doneMediaRoot(), ".copy-"));
    try {
      const after = await copy(frame.src, staging, frame.captureId);
      if (!after) return held && replaceProvisional ? publicFrame(held.frame) : { ...publicFrame(frame), unavailable: true };
      const before = frame.before ? await copy(frame.before, staging, frame.beforeCaptureId) : null;
      const media = [...new Map([after, ...(before ? [before] : [])].map(m => [m.id, m])).values()]
        .map(({ id, mime, bytes }) => ({ id, mime, bytes }));
      const filenames = new Set(media.map(mediaFilename));
      for (const name of await fs.readdir(staging)) if (!filenames.has(name)) await fs.unlink(path.join(staging,name));
      // Keep side identity independent even when both sides have equal pixels.
      const verify = (item: SideCopy, label?: MaterialSource) => {
        const observed = item.source ?? label;
        return retainedSource(observed, item.id, item.witness, observed?.kind === "checkout" ? observed.lane : undefined, item.expectedKey)
          ?? (observed?.kind === "checkout" ? { kind: "unknown" as const } : undefined);
      };
      // Tag both sides even when unknown provenance and equal digests would
      // otherwise give them the very same URL.
      const source = verify(after, frame.source) ?? (before || after.access?.report ? { kind: "unknown" as const } : undefined);
      const beforeSource = before && (verify(before, frame.beforeSource) ?? { kind: "unknown" as const });
      const saved: DoneFrame = { src: url(owner, after, "after", source, after.witness), ...(source ? { source } : {}),
        ...(before ? { before: url(owner, before, "before", beforeSource ?? undefined, before.witness) } : {}),
        ...(beforeSource ? { beforeSource } : {}), caption: frame.caption };
      const entry: Entry = { owner, directory: directoryOf(owner), frame: saved, media, at: now,
        access: { after: after.access, before: before?.access },
        ...(source?.kind === "checkout" ? { afterWitness: after.witness, afterKey: after.expectedKey } : {}),
        ...(beforeSource?.kind === "checkout" ? { beforeWitness: before?.witness, beforeKey: before?.expectedKey } : {}) };
      const previous = rows.findIndex(row => row.owner === owner);
      if (previous >= 0) rows.splice(previous, 1);
      rows.push(entry);
      rows.sort((a,b) => a.at - b.at || a.owner.localeCompare(b.owner));
      const bytes = () => rows.reduce((n,row) => n + row.media.reduce((n,m) => n + m.bytes, 0), 0);
      while (rows.length > DONE_MEDIA_ITEMS || bytes() > DONE_MEDIA_BYTES) rows.shift();
      let encoded = Buffer.byteLength(JSON.stringify(rows));
      while (rows.length && encoded > 256 * 1024) encoded -= Buffer.byteLength(JSON.stringify(rows.shift()!)) + 1;
      if (!rows.includes(entry)) return { ...publicFrame(frame), unavailable: true };
      const ownedDirectory = path.join(doneMediaRoot(), entry.directory);
      await fs.mkdir(ownedDirectory, { recursive: true, mode: 0o700 });
      for (const mediaFile of filenames) await fs.rename(path.join(staging, mediaFile), path.join(ownedDirectory, mediaFile));
      if (!currentReport(after.access, after.id) || (before && !currentReport(before.access, before.id)))
        return held ? publicFrame(held.frame) : { ...publicFrame(frame), unavailable: true };
      await save(rows);
      await clean(rows);
      return saved;
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
  });
}
/** Kept acknowledgements retain undo's frames. Removing an item retires its
 * media on the next sweep. Read owners under this lock, after awaited copies. */
export async function removeDoneMedia(owners: readonly string[]): Promise<void> {
  return owned(async () => {
    const rows = await index();
    const removed = new Set(owners);
    const kept = rows.filter(row => !removed.has(row.owner));
    if (kept.length !== rows.length) await save(kept);
    await clean(kept);
  });
}
type Scope = ReturnType<typeof requestWorkspaceScope>;

/** At fixation the report row must stand as copied. Afterwards the Done copy
 * outlives it: retention may retire the row, and then the stored project and
 * the caller's file access decide. A row that is still held and changed, was
 * revoked, or an index that cannot be read stops delivery. */
function currentReport(access: SideAccess | undefined, digest: string, fixed = false) {
  const target = access?.report;
  if (!access || !target) return true;
  const row = reportRecord(target.path, target.mention);
  // A changed selector can hide the original row. Only a readable index
  // with no record at this path establishes retirement.
  if (!row) return fixed && !hasBoundPicture(target.path);
  return row.hiddenPathPolicy === 2 && !requiresTask(row) && row.project === access.project
    && row.file.slice(0, 64) === digest && reportSideKey(row) === target.key;
}

function permits(scope: Scope, item: DoneItemV1 | undefined, entry: Entry, side: Side, src: string, id: string) {
  const access = entry.access?.[side];
  if (!currentReport(access, id, true)) return false;
  if (!scope || scope.owner) return true;
  const link = side === "before" ? item?.frame?.before : item?.frame?.src;
  const selected = side === "before" ? entry.frame.before : entry.frame.src;
  const label = side === "before" ? entry.frame.beforeSource : entry.frame.source;
  const witness = side === "before" ? entry.beforeWitness : entry.afterWitness;
  if (selected !== src) return false;
  const query = new URLSearchParams(src.split("?")[1]);
  if (label) {
    if (query.get("side") !== side || query.get("binding") !== binding(label, witness, access, entry.owner, side)) return false;
  } else if (query.has("side") || entry.frame.before || access?.report) return false;
  return !!item && !item.frame?.unavailable && link === src && scope.access(item.project) !== "none"
    && !!access && typeof access.project === "string" && scope.canReadFile(access.project);
}

/** Keep private source references in the manifest. A pending migration or
 * legacy entry cannot establish a member's right to its thumbnail. */
export async function visibleDoneItems(request: NextRequest, memberId: string, items: DoneItemV1[]) {
  const rows = await index().catch(() => {
    console.warn("[done] frame permissions unavailable");
    return [] as Entry[];
  });
  const scope = requestWorkspaceScope(request);
  if (!scope || scope.owner || scope.memberId !== memberId) return [];
  const entries = new Map(rows.map(entry => [entry.owner, entry]));
  return items.filter(item => scope.access(item.project) !== "none").map(item => {
    const entry = entries.get(item.key);
    if (!item.frame) return item;
    const visible = (side: Side, src: string) => {
      if (!entry || src !== (side === "before" ? entry.frame.before : entry.frame.src)) return false;
      const id = new URLSearchParams(src.split("?")[1]).get("media");
      return !!id && permits(scope, item, entry, side, src, id);
    };
    if (!visible("after", item.frame.src)) return { ...item, frame: null };
    if (!item.frame.before || visible("before", item.frame.before)) return item;
    const frame = { ...item.frame };
    delete frame.before;
    delete frame.beforeSource;
    delete frame.beforeCaptureId;
    return { ...item, frame };
  });
}

/** The item id and bounded manifest name the only bytes this route can serve. */
export async function doneMediaGET(req: NextRequest, owner: string, id: string): Promise<NextResponse> {
  return withViewerOperation("done.media", () => serveDoneMedia(req,owner,id));
}
async function serveDoneMedia(req: NextRequest, owner: string, id: string): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(req); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(req)); if (anonymous) return anonymous;
  if (req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return NextResponse.json({ error: "finished frames are operator-only" }, { status: 403 });
  const params = req.nextUrl.searchParams;
  if (!validPictureQuery(params) || params.get("done") !== owner || params.get("media") !== id)
    return NextResponse.json({ error: "frames were not retained" }, { status: 404 });
  let handle;
  try {
    const watch = await watchMediaAccess(req, [path.join(doneMediaRoot(), "index.json")], "frame access changed");
    const entry = (await index()).find(row => row.owner === owner);
    const media = entry?.media.find(m => m.id === id);
    if (!entry || !media) return NextResponse.json({ error: "frames were not retained" }, { status: 404 });
    const sideName = params.get("side") === "before" ? "before" : "after";
    const requested = "/api/image?" + params.toString();
    if (entry.access && !params.has("side") && requested !== entry.frame.src) throw new Error("missing side");
    const allowed = (scope: Scope) => permits(scope, scope && !scope.owner ? doneItem(owner) : undefined,
      entry, sideName, requested, id);
    if (!allowed(watch.caller)) throw new Error("frame access denied");
    const assertAccess = () => watch.check(async scope => {
      const current = (await index()).find(row => row.owner === owner);
      return JSON.stringify(current) === JSON.stringify(entry) && allowed(scope);
    });
    const root = await fs.realpath(doneMediaRoot());
    handle = await openAdmitted(path.join(root, entry.directory, mediaFilename(media)));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== media.bytes) throw new Error("unavailable copy");
    const head = Buffer.alloc(Math.min(stat.size, 512));
    await handle.read(head,0,head.length,0);
    if (!sniffPrototype(media.mime,head)) throw new Error("invalid copy");
    const sides = req.nextUrl.searchParams.getAll("side");
    const side = sides[0];
    if (sides.length > 1 || side !== undefined && side !== "before" && side !== "after") throw new Error("invalid frame selector");
    const keys = req.nextUrl.searchParams.getAll("binding");
    const selected = side === "before" ? entry.frame.before : entry.frame.src;
    const label = side === "before" ? entry.frame.beforeSource : entry.frame.source;
    const witness = side === "before" ? entry.beforeWitness : entry.afterWitness;
    // The old URL still pins its own bytes. It cannot confer trust on a
    // stored description from before independent witnesses existed.
    const source = side && (retainedSource(label, media.id, witness, label?.kind === "checkout" ? label.lane : undefined,
      side === "before" ? entry.beforeKey : entry.afterKey)
      ?? { kind: "unknown" as const });
    // A provisional frame can be replaced with the same pixels from a
    // different revision. Never pair an old side URL with the new label.
    if (side && (!selected || keys.length !== 1 || selected !== "/api/image?" + new URLSearchParams({
      done: owner, media: id, side, binding: keys[0]!,
    }))) throw new Error("missing frame source");
    const currentSource = source && label && (source.kind !== "checkout" || keys[0] === binding(label, witness, entry.access?.[sideName], owner, sideName))
      ? source : { kind: "unknown" as const };
    let proof: string | undefined;
    if (side && req.headers.get(MATERIAL_HEADER) === "1") {
      const source = currentSource;
      let reach;
      if (source.kind === "checkout") {
        const { findPipelineRecord } = await import("@/lib/pipelines/store");
        const lane = findPipelineRecord(source.lane);
        if (lane) {
          reach = (await reachForMaterials([source], lane.project, req.signal))[source.revision];
          const workspace = requestWorkspaceScope(req);
          if (workspace && !workspace.canReadFile(lane.project)) throw new Error("access changed");
        }
      }
      proof = JSON.stringify({ sha256: media.id, source, reach });
    }
    const deadline = watch.deadline;
    const body = await verifiedWindow(handle, stat.size, media.id, 0, stat.size - 1, req.signal, deadline);
    handle = undefined;
    const stream = await authorizedBody(body, assertAccess, req.signal, deadline);
    return new NextResponse(stream, { headers: { "content-type": media.mime, "content-length": String(stat.size),
      ...(proof ? { [MATERIAL_HEADER]: proof } : {}), "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
  } catch {
    return NextResponse.json({ error: "frames were not retained" }, { status: 404 });
  } finally { await handle?.close(); }
}
