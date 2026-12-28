import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import type { AttemptMutationWatch } from "./attemptMutationFence";

// The observer runs synchronously inside validation. Only these descriptors
// in the sweep helper itself belong to the fence.
const observing = new Set<number>();
export const isAttemptWatch = (pid: number, fd: number) => pid === process.pid && observing.has(fd);

function openQueue() {
  const ffi = createRequire(import.meta.url)(`bun:${"ffi"}`) as typeof import("bun:ffi");
  const lib = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
    kqueue: { args: [], returns: "i32" },
    kevent64: { args: ["i32", "ptr", "i32", "ptr", "i32", "u32", "ptr"], returns: "i32" },
  });
  const queue = lib.symbols.kqueue();
  if (queue < 0) { lib.close(); throw new Error("kqueue"); }
  // sys/event.h, struct kevent64_s. Zero timespec for a nonblocking drain.
  const event = Buffer.alloc(48), timeout = Buffer.alloc(16);
  const poll = (add: boolean) => lib.symbols.kevent64(queue, ffi.ptr(event), add ? 1 : 0,
    ffi.ptr(event), add ? 0 : 1, 0, ffi.ptr(timeout));
  return {
    add(fd: number) {
      event.writeBigUInt64LE(BigInt(fd));
      event.writeInt16LE(-4, 8); // EVFILT_VNODE
      event.writeUInt16LE(1, 10); // EV_ADD
      event.writeUInt32LE(0x7f, 12); // DELETE WRITE EXTEND ATTRIB LINK RENAME REVOKE
      return poll(true) === 0;
    },
    unchanged: () => poll(false) === 0,
    close() { fs.closeSync(queue); lib.close(); },
  };
}

/** Keep vnode watches for scratch and markers. Bracket structural checkout
 * reads with nanosecond directory versions so even very large unrelated
 * checkouts cost no descriptors. For selective ancestor
 * watches compare just the named binding (including absence) around the
 * validators, so unrelated traffic in the home and state roots can continue.
 * A database write requires another row read inside the same fence. */
export function darwinMutationCurrent(watches: readonly AttemptMutationWatch[], validate: () => boolean,
  budgetMs: number, authority?: () => boolean) {
  let queue: ReturnType<typeof openQueue>;
  try { queue = openQueue(); }
  catch { throw new AttemptTempBudgetDeferred("attempt mutation fence unavailable on this platform (kqueue)"); }
  const until = performance.now() + Math.min(30_000, budgetMs);
  const budget = () => {
    if (!(performance.now() < until)) throw new AttemptTempBudgetDeferred("attempt mutation fence time budget exhausted");
  };
  const changed = () => {
    if (authority) throw new AttemptTempBudgetDeferred("attempt mutation fence filesystem proof changed");
    return false;
  };
  const fds: number[] = [];
  const whole = new Map<string, boolean>();
  const structural = new Set<string>();
  const entries = new Map<string, boolean | "authority">();
  const version = (file: string, content: boolean | "authority") => {
    budget();
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st) return "absent";
    const binding = [st.dev, st.ino, st.birthtimeNs, st.mode, st.uid, st.gid];
    if (structural.has(file) || st.isSymbolicLink() || content && !st.isDirectory()) binding.push(st.ctimeNs, st.mtimeNs, st.size);
    return binding.join(":");
  };
  let unavailable = false;
  try {
    for (const watch of watches) {
      budget();
      if (typeof watch === "string") whole.set(watch, true);
      else if ("file" in watch) { if (!whole.has(watch.file)) whole.set(watch.file, false); }
      else if (!watch.entries && watch.content === false) {
        structural.add(watch.directory);
        if (!entries.has(watch.directory)) entries.set(watch.directory, false);
      } else if (!watch.entries) whole.set(watch.directory, true);
      else for (const name of watch.entries) {
        const file = path.join(watch.directory, name), prior = entries.get(file);
        const content = watch.content ?? true;
        entries.set(file, prior === true || content === true ? true : prior || content);
      }
    }
    for (const [file, directory] of whole) {
      budget();
      try {
        // O_EVTONLY avoids blocking on special files. Never follow a replacement link.
        const fd = fs.openSync(file, 0x8000 | fs.constants.O_NOFOLLOW | (directory ? fs.constants.O_DIRECTORY : 0));
        fds.push(fd); observing.add(fd);
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!queue.add(fd)) { unavailable = true; break; }
        const current = fs.lstatSync(file, { bigint: true });
        if (opened.dev !== current.dev || opened.ino !== current.ino || directory && !current.isDirectory()) return changed();
      } catch { unavailable = true; break; }
    }
    const before = new Map<string, string>();
    for (const [file, content] of entries) before.set(file, version(file, content));
    budget();
    if (!validate()) return false;
    if (unavailable) throw new AttemptTempBudgetDeferred("attempt mutation fence vnode watch unavailable");
    for (;;) {
      budget();
      if (authority && !authority()) throw new AttemptTempBudgetDeferred("attempt mutation fence authority changed");
      let retry = false;
      for (const [file, content] of entries) {
        const after = version(file, content);
        if (before.get(file) === after) continue;
        if (content !== "authority" || !authority) return changed();
        before.set(file, after);
        retry = true;
      }
      budget();
      if (!queue.unchanged()) return changed();
      if (!retry) return true;
    }
  } finally {
    try { queue.close(); }
    finally { for (const fd of fds) { observing.delete(fd); fs.closeSync(fd); } }
  }
}
