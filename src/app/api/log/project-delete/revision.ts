import { createHash } from "node:crypto";
import fs from "node:fs/promises";

/** A rename changes ctime. Device, inode, birth time, size and mtime travel
 * with the file, so the final check can inspect the actual staged object. */
export async function deletionRevision(registrations: string, paths: readonly string[], staged?: ReadonlyMap<string, string>) {
  const digest = createHash("sha256").update(registrations);
  for (const target of [...paths].sort()) {
    const stat = await fs.lstat(staged?.get(target) ?? target, { bigint: true }).catch(() => null);
    if (!stat?.isFile()) return null;
    digest.update(JSON.stringify([target, String(stat.dev), String(stat.ino), String(stat.birthtimeNs),
      String(stat.size), String(stat.mtimeNs)]));
  }
  return digest.digest("hex");
}
