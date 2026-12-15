import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { openAdmitted } from "@/lib/artifact/localFile";
import type { IndexedImage } from "./transcriptIndex";

/** Private, disposable metadata for unfinished Done searches. No transcript
 * body or image bytes. Only the current scanner's ordered inputs can resume
 * the search. Completion retires it, overflow evicts oldest writes first. */
const MAX_SEARCHES = 128;
// Shared by all partial searches. Never reserve a full image allowance
// per transcript, or charge these metadata files as retained Done rasters.
const MAX_BYTES = 4 * 1024 * 1024;

export interface SavedTranscript {
  signature: string;
  offset: number;
  skipping: boolean;
  lastTs: number;
  reads: [string, string][];
  images: IndexedImage[];
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function valid(row: SavedTranscript) {
  return row && typeof row.signature === "string" && Number.isSafeInteger(row.offset) && row.offset >= 0
    && typeof row.skipping === "boolean" && Number.isFinite(row.lastTs)
    && Array.isArray(row.reads) && row.reads.length <= 256
    && row.reads.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === "string"))
    && Array.isArray(row.images) && row.images.length <= 2000 && row.images.every(image =>
      image && typeof image.key === "string" && ["read", "pasted", "named"].includes(image.via) && Number.isFinite(image.ts)
      && (image.itemId === undefined || typeof image.itemId === "string")
      && (image.path === undefined || typeof image.path === "string")
      && (image.inline === undefined || (image.inline && Number.isSafeInteger(image.inline.offset)
        && image.inline.offset >= 0 && image.inline.offset < row.offset && Number.isSafeInteger(image.inline.ordinal)
        && image.inline.ordinal >= 0 && typeof image.inline.media === "string" && Number.isSafeInteger(image.inline.bytes)
        && image.inline.bytes > 0 && /^[a-f0-9]{64}$/.test(image.inline.sha256))));
}

export async function albumCheckpoint(paths: readonly string[]) {
  const directory = statePath("done-media", "album-progress");
  const key = hash(JSON.stringify(paths));
  const filename = path.join(directory, key);
  let rows: (SavedTranscript | null)[] = [];
  let existing = false;
  try {
    const file = await openAdmitted(path.join(await fs.realpath(directory), key));
    try {
      existing = true;
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("invalid album checkpoint size");
      const content = await file.readFile("utf8");
      const parsed = JSON.parse(content.slice(64));
      if (hash(key + content.slice(64)) !== content.slice(0, 64) || !Array.isArray(parsed)
        || parsed.length !== paths.length || !parsed.every(row => row === null || valid(row)))
        throw new Error("invalid album checkpoint");
      rows = parsed;
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[done] unreadable album checkpoint");
  }
  return { rows, async save(next: (SavedTranscript | null)[] | null) {
    const temporary = filename + "." + randomUUID();
    try {
      if (!next) {
        if (existing) await fs.rm(filename, { force: true });
        return;
      }
      const payload = JSON.stringify(next);
      if (Buffer.byteLength(payload) + 64 > MAX_BYTES || !next.every(row => row === null || valid(row)))
        throw new Error("album checkpoint exceeds limits");
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, hash(key + payload) + payload, { flag: "wx", mode: 0o600, flush: true });
      await fs.rename(temporary, filename);
      const names = (await fs.readdir(directory)).filter(name => /^[a-f0-9]{64}$/.test(name));
      const ages = await Promise.all(names.map(async name => {
        const stat = await fs.lstat(path.join(directory, name)).catch(error => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        return { name, at: stat?.mtimeMs ?? 0, bytes: stat?.size ?? 0 };
      }));
      ages.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
      let total = 0;
      for (const [i, row] of ages.entries()) {
        total += row.bytes;
        if (i >= MAX_SEARCHES || total > MAX_BYTES)
          await fs.rm(path.join(directory, row.name), { force: true });
      }
    } catch (error) {
      console.warn("[done] album checkpoint unavailable", (error as NodeJS.ErrnoException).code ?? "invalid metadata");
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  } };
}
