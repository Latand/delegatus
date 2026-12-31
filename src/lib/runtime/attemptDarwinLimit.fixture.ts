import fs from "node:fs";
import path from "node:path";
import { dlopen, ptr } from "bun:ffi";
import type { ProcessScan } from "@/lib/tempSweep";
import { attemptMutationCurrent } from "./attemptMutationFence";
import { cleanDarwinFixtures, fixture, mac, nativeScan } from "./attemptDarwin.testSupport";

// Started by attemptDarwin.test.ts in a plain Bun process whose soft limit is
// 256, the macOS default. Bun may raise it at startup, so it is set again
// below, before the sweep. The last line of stdout is the result.
const route = process.argv[2];
if (route !== "ordinary" && route !== "cleaner") throw new Error("unknown cleanup route");
const NOFILE = mac ? 8 : 7;
const open = () => fs.readdirSync("/dev/fd").length;
// Lifted before cleanup, so a failure under the limit is the one reported.
let lift = () => {};
try {
  const f = fixture(), repo = path.join(f.root, "checkout");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const dirs = Array.from({ length: 300 }, (_, n) => path.join(repo, String(n)));
  for (const directory of dirs) fs.mkdirSync(directory);
  const lib = dlopen(mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    getrlimit: { args: ["i32", "ptr"], returns: "i32" }, setrlimit: { args: ["i32", "ptr"], returns: "i32" },
  });
  const limit = Buffer.alloc(16);
  const soft = () => {
    if (lib.symbols.getrlimit(NOFILE, ptr(limit)) !== 0) throw new Error("getrlimit");
    return Number(limit.readBigUInt64LE());
  };
  // Enter the fixture before limiting descriptors. The scan and mutation
  // fence both run under the limit.
  const read = mac ? nativeScan(repo) : (): ProcessScan => ({ ownNamespace: null, processes: [] });
  const runtimeLimit = soft();
  const saved = Buffer.from(limit);
  lift = () => { lib.symbols.setrlimit(NOFILE, ptr(saved)); lib.close(); };
  limit.writeBigUInt64LE(BigInt(256));
  if (lib.symbols.setrlimit(NOFILE, ptr(limit)) !== 0) throw new Error("setrlimit");
  const descriptors = { runtimeLimit, limit: soft(), beforeSweep: open(), peakAtScan: 0, afterSweep: 0 };
  // The scan also runs inside the fence, while its watches are open.
  const report = await f[route](directories => {
    descriptors.peakAtScan = Math.max(descriptors.peakAtScan, open());
    return read(directories);
  });
  descriptors.afterSweep = open();
  const scratchLeft = fs.existsSync(f.directory);
  const lateLinkAdmitted = attemptMutationCurrent(dirs.map(directory => ({ directory, content: false })), () => {
    fs.symlinkSync(f.directory, path.join(dirs[299]!, "late"));
    return true;
  });
  console.log(JSON.stringify({ descriptors, directories: dirs.length, report, scratchLeft, lateLinkAdmitted }));
} finally { lift(); cleanDarwinFixtures(); }
