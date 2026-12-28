// @ts-check
import { installMessages } from "./install-messages.mjs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { basename, delimiter } from "node:path";
import { promisify } from "node:util";

// 192 MiB covers the 130+ MiB releases. The pack gate requires at least
// 25% headroom above the compressed tarball and checks the actual bytes.
export const archiveLimit = 192 * 1024 * 1024;
export const nodeRepair = installMessages.en.node;

// bun --bun prepends its node shim. Search the service's original PATH
// for both the version check and the verifier.
/** @param {NodeJS.ProcessEnv} [env] */
export function nodeEnvironment(env = process.env) {
  const PATH = (env.PATH ?? "").split(delimiter)
    .filter(dir => dir && !basename(dir).startsWith("bun-node-")).join(delimiter);
  return { ...env, PATH };
}

/** @param {NodeJS.ProcessEnv} [env] */
export async function requireUpdateNode(env = process.env) {
  try {
    await promisify(execFile)("node", ["-e", `
      const [major, minor] = process.versions.node.split(".").map(Number);
      if (process.versions.bun || major < 20 || (major === 20 && minor < 9)) process.exit(1);
    `], { env: nodeEnvironment(env), timeout: 5000, killSignal: "SIGKILL", maxBuffer: 4096 });
  } catch {
    throw new Error(nodeRepair);
  }
}

/** Stream the signed subject to an exclusive file. The caller checks both
 * digests before giving the installer its path.
 * @param {Response} response
 * @param {string} file
 */
export async function downloadArchive(response, file) {
  if (!response.ok || !response.body) throw new Error("npm provenance data is unavailable");
  const reader = response.body.getReader();
  try {
    if (Number(response.headers.get("content-length")) > archiveLimit) throw new Error("npm archive exceeds its size limit");
    const handle = await open(file, "wx", 0o600);
    try {
      const hash = createHash("sha512");
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return hash.digest();
          size += value.byteLength;
          if (size > archiveLimit) throw new Error("npm archive exceeds its size limit");
          hash.update(value);
          await handle.writeFile(value);
        }
      } finally { await handle.close(); }
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
  } finally { await reader.cancel().catch(() => {}); }
}
