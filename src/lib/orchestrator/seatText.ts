import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { projectAliasKeys } from "@/lib/projects/aliases";

// Viewer-owned, retained with installation state across wake acknowledgments,
// attempt cleanup and seat rotations. A different body cannot replace a link
// already frozen in a mandate or an outbox entry.
function directory() {
  return path.resolve(statePath("seat-text"));
}

function projectPrefix(project: string) {
  return createHash("sha256").update(project).digest("hex").slice(0, 24) + "-";
}

export function seatTextPath(project: string, digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("invalid seat text digest");
  return path.join(directory(), projectPrefix(project) + digest + ".txt");
}

export function handoffTextPath(project: string, text: string): string {
  return seatTextPath(project, createHash("sha256").update("handoff:").update(text).digest("hex"));
}

export function seatTextLink(file: string): string {
  return `\nfull text: ${file}\nSandbox read via get_orchestrator(project, seatTextPath).`;
}

export async function saveSeatText(project: string, text: string, agendaDigest?: string): Promise<string> {
  const file = agendaDigest ? seatTextPath(project, agendaDigest) : handoffTextPath(project, text);
  const root = path.dirname(file);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error("invalid seat text directory");
  const temporary = path.join(root, randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    return file;
  } finally {
    await rm(temporary, { force: true });
  }
}

// Restricted file tools may only open the working tree. Serve a page from
// this project's exact link without granting filesystem access to state.
function seatTextBelongsTo(project: string, file: string): boolean {
  const digest = /-([a-f0-9]{64})\.txt$/.exec(file)?.[1];
  return !!digest && projectAliasKeys(project).some(key => file === seatTextPath(key, digest));
}

export async function readSeatText(project: string, file: unknown, offset: unknown) {
  if (typeof file !== "string" || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return null;
  if (!seatTextBelongsTo(project, file)) return null;
  const root = await lstat(directory());
  const entry = await lstat(file);
  if (!root.isDirectory() || !entry.isFile() || entry.nlink !== 1 || offset >= entry.size) return null;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (stat.dev !== entry.dev || stat.ino !== entry.ino || !stat.isFile()) return null;
    const bytes = Buffer.alloc(8_192);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
    if (!bytesRead || (bytes[0]! & 0xc0) === 0x80) return null;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(bytes.subarray(0, bytesRead), { stream: offset + bytesRead < stat.size });
    const next = offset + Buffer.byteLength(text);
    if (!seatTextBelongsTo(project, file)) return null;
    return { text, nextByteOffset: next < stat.size ? next : null };
  } finally {
    await handle.close();
  }
}
