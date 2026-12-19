import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { validPictureFailures, mentionPattern, type PictureFailure } from "./mention";

// A task revision and an append receipt can already be visible when a copy
// fails. Preserve the refusal independently of both writers. Only failures
// occupy space. 256 shards × 256 immutable records, oldest write leaves first.
const directory = (mention: string) => statePath("task-picture-failures", mention.slice(0, 2));

export async function saveTaskFailures(mention: string, failures: Record<string, PictureFailure>) {
  if (!mentionPattern.test(mention) || !validPictureFailures(failures)) throw new Error("invalid picture failure");
  const encoded = JSON.stringify(failures);
  if (Buffer.byteLength(encoded) > 8192) throw new Error("picture failure exceeds its bound");
  const dir = directory(mention);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await withFileTransactionAsync(path.join(dir, "owner"), "picture failure store busy", async () => {
    const names = (await fs.readdir(dir)).filter(name => mentionPattern.test(name));
    if (names.includes(mention)) return;
    const pending = path.join(dir, "pending");
    await fs.rm(pending, { force: true });
    await fs.writeFile(pending, encoded, { flag: "wx", mode: 0o600, flush: true });
    if (names.length >= 256) {
      const ages = await Promise.all(names.map(async name => ({ name, at: (await fs.lstat(path.join(dir, name))).mtimeMs })));
      ages.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
      for (const row of ages.slice(0, ages.length - 255)) await fs.unlink(path.join(dir, row.name));
    }
    await fs.rename(pending, path.join(dir, mention));
  }, { label: "media.chat", waitMs: 2000 });
}

export async function taskFailure(mention: string, side: string): Promise<PictureFailure | undefined> {
  if (!mentionPattern.test(mention) || !mentionPattern.test(side)) return;
  try {
    const file = await fs.open(path.join(directory(mention), mention), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192) throw new Error("invalid picture result");
      const data = Buffer.alloc(stat.size + 1);
      const result = await file.read(data, 0, data.length, 0);
      if (result.bytesRead !== stat.size) throw new Error("short picture result");
      const reasons: unknown = JSON.parse(data.toString("utf8", 0, stat.size));
      if (!validPictureFailures(reasons)) throw new Error("invalid picture result");
      return reasons[side];
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[report-media] task unavailable-ledger");
      return "unavailable-ledger";
    }
  }
}
