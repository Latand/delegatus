import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

// Bun cannot verify the TUF root signatures. Reject Bun's node shim too.
export async function requireProvenanceNode() {
  try {
    await promisify(execFile)("node", ["-e", "if (process.versions.bun) process.exit(1)"], {
      timeout: 5000, killSignal: "SIGKILL",
    });
  } catch {
    throw new Error("Self-update needs Node.js to verify npm provenance. Install Node.js on the Delegatus service PATH.");
  }
}

export const archiveLimitMiB = 256;

/** Stream to a private, exclusive file. Only return it after both digests agree. */
export async function savePackageArchive(body, directory, sha512, integrity, signal) {
  const path = join(directory, `verified-${randomUUID()}.tgz`);
  const file = await open(path, "wx", 0o600);
  try {
    const hash = createHash("sha512");
    let size = 0;
    try {
      for await (const chunk of body) {
        signal.throwIfAborted();
        size += chunk.byteLength;
        if (size > archiveLimitMiB * 1024 * 1024) throw new Error(`npm archive exceeds the ${archiveLimitMiB} MiB limit`);
        hash.update(chunk);
        await file.writeFile(chunk);
      }
    } finally { await file.close(); }
    const digest = hash.digest();
    if (digest.toString("hex") !== sha512 || integrity !== `sha512-${digest.toString("base64")}`) {
      throw new Error("package archive does not match its signed provenance");
    }
    signal.throwIfAborted();
    return { path, remove: () => rm(path, { force: true }) };
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}
