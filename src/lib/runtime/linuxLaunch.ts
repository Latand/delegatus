import fs from "node:fs";
import { createHash } from "node:crypto";

/** A launched agent's children inherit its launch capability across exec and
 * reparenting. Callers compare the digest only; the environment itself is
 * never returned. */
export function launchDigest(pid: number): string | null {
  try {
    const fd = fs.openSync(`/proc/${pid}/environ`, "r");
    try {
      const bytes = Buffer.alloc(128 * 1024);
      const size = fs.readSync(fd, bytes);
      const matches = bytes.subarray(0, size).toString("utf8").split("\0").slice(0, -1)
        .filter(value => /^LLV_SPAWN_CAPABILITY=[\w-]{43}$/.test(value));
      return matches.length === 1 ? createHash("sha256").update(matches[0]!.slice("LLV_SPAWN_CAPABILITY=".length)).digest("hex") : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function openPidfdLibrary() {
  try {
    // Viewer bundles also load under Node. Resolve the optional Bun builtin
    // at the Linux signal boundary, as the registry does for bun:sqlite.
    const ffi = process.getBuiltinModule?.("bun:ffi") as typeof import("bun:ffi") | undefined;
    return ffi?.dlopen("libc.so.6", {
      pidfd_open: { args: ["i32", "u32"], returns: "i32" },
      pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    }) ?? null;
  } catch { return null; }
}
let pidfds: ReturnType<typeof openPidfdLibrary> | undefined;

/** pidfd_open and pidfd_send_signal, or null where the runtime cannot load them. */
export function linuxPidfds() {
  if (pidfds === undefined) pidfds = openPidfdLibrary();
  return pidfds;
}
