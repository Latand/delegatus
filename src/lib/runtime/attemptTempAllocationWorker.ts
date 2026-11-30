import fs from "node:fs";
import path from "node:path";

export type AttemptAllocationSample = {
  identity: string;
  bytes: number;
  links: [inode: string, bytes: number][];
};

const identity = (stat: fs.BigIntStats) => `${Number(stat.dev)}:${Number(stat.ino)}`;
const descriptorPaths = process.platform === "linux" && fs.existsSync("/proc/self/fd");

function sample(directory: string): AttemptAllocationSample {
  const root = fs.lstatSync(directory, { bigint: true });
  if (!root.isDirectory()) throw new Error("allocation root changed");
  const links = new Map<string, number>();
  let bytes = 0;
  function walk(file: string, stat: fs.BigIntStats) {
    if (stat.dev !== root.dev) return;
    const allocated = Number(stat.blocks) * 512;
    if (!stat.isDirectory()) {
      if (stat.nlink > 1) {
        const inode = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
        if (links.has(inode)) return;
        links.set(inode, allocated);
      }
      bytes += allocated;
      return;
    }
    bytes += allocated;
    // Bind descendants to the directory we statted and never open a
    // replacement symlink as a directory.
    const fd = descriptorPaths ? fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY) : undefined;
    try {
      if (fd !== undefined && identity(fs.fstatSync(fd, { bigint: true })) !== identity(stat)) throw new Error("allocation directory changed");
      const current = fd === undefined ? file : `/proc/self/fd/${fd}`;
      const entries = fs.opendirSync(current);
      try {
        for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
          const child = path.join(current, entry.name);
          walk(child, fs.lstatSync(child, { bigint: true }));
        }
      } finally { entries.closeSync(); }
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  walk(directory, root);
  const current = fs.lstatSync(directory, { bigint: true });
  if (!current.isDirectory() || identity(current) !== identity(root)) throw new Error("allocation root changed");
  return { identity: identity(root), bytes, links: [...links] };
}

if (import.meta.main) for (const [index, directory] of process.argv.slice(2).entries()) {
  // Write the start separately so a timeout distinguishes the stalled
  // operand from any roots the child has yet to visit.
  fs.writeSync(1, `${index}\n`);
  let observed: AttemptAllocationSample;
  try { observed = sample(directory); } catch { continue; }
  const row = Buffer.from(`${JSON.stringify(observed)}\n`);
  for (let offset = 0; offset < row.length;) offset += fs.writeSync(1, row, offset, row.length - offset);
}
