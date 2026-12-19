import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

export interface MarkerWitness { token: string; queue: number; mount: number; rules: number }

const clean = Buffer.from([0]);
const invalid = Buffer.from([1]);
const maxRulesBytes = 128 * 1024;
const localFilesystems = new Set([0xef53, 0x9123683e, 0x58465342, 0x01021994, 0x794c7630, 0x2fc12fc1]);

function kernel() {
  const ffi = createRequire(import.meta.url)(`bun:${"ffi"}`) as typeof import("bun:ffi");
  return {
    ffi, lib: ffi.dlopen("libc.so.6", {
      inotify_init1: { args: ["i32"], returns: "i32" },
      inotify_add_watch: { args: ["i32", "cstring", "u32"], returns: "i32" },
      memfd_create: { args: ["cstring", "u32"], returns: "i32" },
      flock: { args: ["i32", "i32"], returns: "i32" },
      fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
      poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
    }),
  };
}

/** The controller holds the kernel observations and revocation byte across
 * adapter commands. A replacement controller can never resume that token. */
export function openMarkerWitness(): MarkerWitness | undefined {
  if (process.platform !== "linux") return;
  const opened: number[] = [];
  try {
    const { lib } = kernel();
    try {
      const queue = lib.symbols.inotify_init1(0x80800); // NONBLOCK | CLOEXEC
      if (queue < 0) return;
      opened.push(queue);
      const rules = lib.symbols.memfd_create(Buffer.from("delegatus-marker-watch\0"), 1);
      if (rules < 0) throw new Error("marker file unavailable");
      opened.push(rules);
      const mount = fs.openSync("/proc/self/mountinfo", "r");
      opened.push(mount);
      fs.writeSync(rules, clean, 0, 1, 0);
      return { token: randomUUID(), queue, mount, rules };
    } finally { lib.close(); }
  } catch { for (const fd of opened) fs.closeSync(fd); }
}

export function closeMarkerWitness(w?: MarkerWitness) {
  if (w) for (const fd of [w.queue, w.mount, w.rules]) fs.closeSync(fd);
}

export function adapterMarkerWitness(value: unknown): MarkerWitness | undefined {
  const w = value as Partial<MarkerWitness> | null;
  if (!w || typeof w.token !== "string" || ![3, 4].includes(w.queue ?? -1)
    || w.mount !== w.queue! + 1 || w.rules !== w.queue! + 2) return;
  try {
    if (fs.readlinkSync("/proc/self/fd/" + w.queue) !== "anon_inode:inotify"
      || !fs.readlinkSync("/proc/self/fd/" + w.mount).endsWith("/mountinfo")
      || !fs.readlinkSync("/proc/self/fd/" + w.rules).includes("memfd:delegatus-marker-watch")) return;
    const { lib } = kernel();
    try {
      if ([w.queue!, w.mount!, w.rules!].every(fd => lib.symbols.fcntl(fd, 2, 1) === 0)) return w as MarkerWitness;
    } finally { lib.close(); }
  } catch { /* The controller supplied no usable witness. */ }
}

export function markerWitnessCurrent(w: MarkerWitness) {
  // Reopen for a distinct open-file-description lock. Duplicated inherited
  // descriptors alone would allow two readers to consume the same queue.
  const fd = fs.openSync("/proc/self/fd/" + w.rules, "r+");
  const { ffi, lib } = kernel();
  try {
    if (lib.symbols.flock(fd, 2 | 4) !== 0) return false; // exclusive nonblocking
    const size = fs.fstatSync(fd).size;
    if (size < 1 || size > maxRulesBytes) return false;
    const data = Buffer.alloc(size);
    if (fs.readSync(fd, data, 0, size, 0) !== size || data[0] !== 0) return false;
    const poll = Buffer.alloc(16);
    poll.writeInt32LE(w.queue); poll.writeInt16LE(1, 4);
    poll.writeInt32LE(w.mount, 8); poll.writeInt16LE(2, 12);
    if (lib.symbols.poll(ffi.ptr(poll), BigInt(2), 0) === 0) return true;
    // A reader dying after read(2) must leave the observation revoked.
    if (fs.writeSync(fd, invalid, 0, 1, 0) !== 1 || poll.readInt16LE(14) !== 0 || poll.readInt16LE(6) !== 1) return false;
    const names = new Set(data.subarray(1).toString().trimEnd().split("\n"));
    const bytes = Buffer.alloc(16384);
    for (let page = 0; page < 64; page++) {
      let length: number;
      try { length = fs.readSync(w.queue, bytes, 0, bytes.length, null); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") return false;
        if (lib.symbols.poll(ffi.ptr(poll), BigInt(2), 0) !== 0) return false;
        return fs.writeSync(fd, clean, 0, 1, 0) === 1;
      }
      if (!length) return false;
      for (let i = 0; i < length;) {
        if (i + 16 > length) return false;
        const wd = bytes.readInt32LE(i), count = bytes.readUInt32LE(i + 12);
        if (wd < 0 || !count || i + 16 + count > length) return false;
        const name = bytes.subarray(i + 16, i + 16 + count).toString().replace(/\0.*$/, "");
        if (!name || names.has(JSON.stringify([wd, name]))) return false;
        i += 16 + count;
      }
    }
    return false;
  } finally { fs.closeSync(fd); lib.close(); }
}

export function watchMarkerSources(w: MarkerWitness, contents: string[], bindings: string[]) {
  const { lib } = kernel();
  let lock = -1;
  try {
    lock = fs.openSync("/proc/self/fd/" + w.rules, "r+");
    if (lib.symbols.flock(lock, 2 | 4) !== 0) return false;
    const watch = (name: string, mask: number) => {
      if (!localFilesystems.has(fs.statfsSync(name).type >>> 0) || fs.lstatSync(name).isSymbolicLink()) return -1;
      return lib.symbols.inotify_add_watch(w.queue, Buffer.from(name + "\0"), mask | 0x2000000 | 0x20000000);
    };
    const data = new Set(contents);
    const rules = [];
    for (const filename of new Set([...contents, ...bindings])) {
      if (!path.isAbsolute(filename) || path.resolve(filename) !== filename) return false;
      for (let child = filename; child !== path.dirname(child); child = path.dirname(child)) {
        const wd = watch(path.dirname(child), 0xfc0 | 0x1000000);
        if (wd < 0) return false;
        rules.push(JSON.stringify([wd, path.basename(child)]));
      }
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      // SQLite's normal chmod is unrelated to row identity. Parent name
      // watches still see unlink/relink and exchange, even through hardlinks.
      if (stat && (!stat.isFile() || watch(filename, data.has(filename) ? 0xc06 : 0xc00) < 0)) return false;
    }
    const payload = Buffer.from([...new Set(rules)].join("\n") + "\n");
    const offset = fs.fstatSync(w.rules).size;
    if (offset + payload.length > maxRulesBytes || fs.writeSync(w.rules, payload, 0, payload.length, offset) !== payload.length) return false;
    fs.closeSync(lock);
    lock = -1;
    return markerWitnessCurrent(w);
  } catch { return false; }
  finally { if (lock >= 0) fs.closeSync(lock); lib.close(); }
}
