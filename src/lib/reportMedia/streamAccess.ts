import fs from "node:fs/promises";
import path from "node:path";
import type { NextRequest } from "next/server";
import { cacheEntryLocations, statePath } from "@/lib/configDir";
import { conversationCatalogGeneration } from "@/lib/scanner/conversationCatalog";
import { requestSession, sessionIsLive } from "@/lib/team/sessions";
import { teamStoreFile } from "@/lib/team/store";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

async function stamp(file: string) {
  try {
    const s = await fs.stat(file, { bigint: true });
    return { inode: [s.dev, s.ino].join(":"), version: [s.size, s.ctimeNs, s.mtimeNs].join(":") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** One stream, one observation. Sample before reading authority. A change to
 * either SQLite database or its WAL, a legacy document, the catalog or an
 * index invalidates that decision. A replaced database ends this stream.
 * The unchanged path performs asynchronous metadata reads only. */
export async function watchMediaAccess(request: NextRequest, files: string[], denial: string) {
  const deadline = Date.now() + 30_000;
  const before = requestWorkspaceScope(request);
  const state = statePath("state.sqlite");
  const team = teamStoreFile();
  const inputs = [state, team, state + "-wal", team + "-wal",
    statePath("project-aliases.json"), statePath("project-curation.json"),
    ...cacheEntryLocations("report-media").map(root => path.join(root, "index.json")), ...files];
  async function bounded<T>(pending: Promise<T>) {
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(denial)), Math.max(0, deadline - Date.now()));
    });
    try { return await Promise.race([pending, expired]); }
    finally { clearTimeout(timer!); }
  }
  const sample = async () => {
    const observations = await bounded(Promise.all(inputs.map(stamp)));
    if (request.signal.aborted || Date.now() >= deadline) throw new Error(denial);
    return {
      identity: JSON.stringify([observations[0]?.inode, observations[1]?.inode]),
      version: JSON.stringify([observations, conversationCatalogGeneration()]),
    };
  };
  const initial = await withViewerOperation("media.verify", sample);
  const caller = requestWorkspaceScope(request);
  if (caller?.memberId !== before?.memberId || caller?.owner !== before?.owner) throw new Error(denial);
  const session = caller && requestSession(request)?.session;
  if (caller && (!session || session.memberId !== caller.memberId)) throw new Error(denial);
  let version = initial.version;
  return { caller, deadline, async check(revalidate: (scope: typeof caller) => boolean | Promise<boolean>) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const next = await sample();
      if (initial.identity !== next.identity || (session && !sessionIsLive(session, Date.now()))) throw new Error(denial);
      if (next.version === version) return;
      const scope = requestWorkspaceScope(request);
      if (scope?.memberId !== caller?.memberId || scope?.owner !== caller?.owner
        || !await bounded(Promise.resolve(revalidate(scope)))) throw new Error(denial);
      // A manifest read may have yielded while a second revocation committed.
      version = next.version;
    }
    throw new Error(denial);
  } };
}

/** verifiedWindow owns the descriptor, integrity checks, cancellation and
 * expiry. Gate the handoff of headers and each verified block, without a
 * second queue of authorized bytes that could outlive a revocation. */
export async function authorizedBody(body: ReadableStream<Uint8Array>, check: () => Promise<void>,
  signal: AbortSignal, deadline: number) {
  const reader = body.getReader();
  async function verify() {
    await withViewerOperation("media.verify", check);
    if (signal.aborted || Date.now() >= deadline) throw new Error("media read expired");
  }
  try { await verify(); }
  catch (error) { await reader.cancel().catch(() => {}); throw error; }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) { controller.close(); return; }
        await verify();
        controller.enqueue(part.value);
      } catch (error) {
        await reader.cancel().catch(() => {});
        controller.error(error);
      }
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 });
}
