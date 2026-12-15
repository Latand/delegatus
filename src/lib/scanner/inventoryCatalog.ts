import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileHandle } from "node:fs/promises";
import { sessionKeyFromTranscript, sessionKeyId } from "@/lib/agent/sessionKey";
import { statePath } from "@/lib/configDir";
import { fsyncPath } from "@/lib/state/durableJson";
import type { FileEntry } from "@/lib/types";

const CATALOG = "files-inventory-catalog.jsonl";
const VERSION = 1;
const READ_BYTES = 64 * 1024;
export const INVENTORY_PAGE_SIZE = 32;

export interface InventoryCatalogRow {
  file: FileEntry;
  firstNativePath: boolean;
}

export function* inventoryCatalogRows(files: Iterable<FileEntry>): Generator<InventoryCatalogRow> {
  const firstPathById = new Map<string, string>();
  for (const file of files) {
    const native = file.engine === "claude" || file.engine === "codex" ? sessionKeyFromTranscript(file.engine, file.path) : null;
    const key = native && sessionKeyId(native);
    if (key !== null && !firstPathById.has(key)) firstPathById.set(key, file.path);
    const firstNativePath = key === null || firstPathById.get(key) === file.path;
    yield { file, firstNativePath };
  }
}

/** The scanner publishes a complete ordered generation by replacing its
 * directory entry. Readers keep the old descriptor across page writes. */
export function publishInventoryCatalog(files: readonly FileEntry[]): void {
  const count = files.length;
  const target = statePath(CATALOG);
  const pending = `${target}.${process.pid}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    const descriptor = fs.openSync(pending, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, JSON.stringify({ version: VERSION, count }) + "\n");
      for (const row of inventoryCatalogRows(files)) fs.writeFileSync(descriptor, JSON.stringify(row) + "\n");
      fs.fsyncSync(descriptor);
    } finally { fs.closeSync(descriptor); }
    fs.renameSync(pending, target);
    fsyncPath(path.dirname(target));
  } finally { fs.rmSync(pending, { force: true }); }
}

export async function* inventoryCatalogPages(): AsyncGenerator<{ rows: InventoryCatalogRow[]; count: number }> {
  let handle: FileHandle;
  try { handle = await fs.promises.open(statePath(CATALOG), "r"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    let remaining: number | null = null;
    let count = 0;
    let rows: InventoryCatalogRow[] = [];
    for await (const line of catalogLines(handle)) {
      if (remaining === null) {
        const header = JSON.parse(line) as { version: number; count: number };
        if (header.version !== VERSION || !Number.isSafeInteger(header.count) || header.count < 0) return;
        count = remaining = header.count;
        continue;
      }
      if (--remaining < 0) throw new Error("Inventory catalog has extra rows");
      rows.push(JSON.parse(line) as InventoryCatalogRow);
      if (rows.length === INVENTORY_PAGE_SIZE) {
        yield { rows, count };
        rows = [];
      }
    }
    if (remaining !== 0) throw new Error("Inventory catalog generation ended early");
    if (rows.length) yield { rows, count };
  } finally {
    await handle.close();
  }
}

async function* catalogLines(handle: FileHandle): AsyncGenerator<string> {
  const buffer = Buffer.allocUnsafe(READ_BYTES);
  let parts: Buffer[] = [];
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    for (let start = 0; start < bytesRead;) {
      const end = buffer.indexOf(10, start);
      if (end < 0 || end >= bytesRead) {
        parts.push(Buffer.from(buffer.subarray(start, bytesRead)));
        break;
      }
      const last = buffer.subarray(start, end);
      const line = parts.length ? Buffer.concat([...parts, last]).toString("utf8") : last.toString("utf8");
      parts = [];
      yield line;
      start = end + 1;
    }
  }
  if (parts.length) throw new Error("Inventory catalog has an incomplete row");
}
