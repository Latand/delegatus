import fs from "node:fs";
import path from "node:path";

const directory = process.argv[2]!;
const mode = process.argv[3];
fs.writeFileSync(path.join(directory, "helper-pid"), String(process.pid));
if (["malformed", "invalid-report"].includes(process.argv[3]!)) {
  process.stdin.once("data", () => process.stdout.write(process.argv[3] === "malformed" ? "invalid\n"
    : JSON.stringify({ kind: "report", report: { kept: [], errors: [] } }) + "\n"));
  await new Promise(() => {});
}
/* The pass is admitted on the machine's memory, which the test controls: healthy
   until `pressured` appears in the fixture directory. */
const read = fs.readFileSync;
(fs as { readFileSync: unknown }).readFileSync = (file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
  if (file === "/proc/meminfo") return `MemTotal: 32768000 kB\nMemAvailable: ${fs.existsSync(path.join(directory, "pressured")) ? 1024000 : 16384000} kB\n`;
  if (file === "/proc/pressure/memory") return "some avg10=0.00\nfull avg10=0.00\n";
  return (read as (...input: unknown[]) => unknown)(file, ...args);
};
const proc = path.join(directory, "proc");
fs.mkdirSync(path.join(proc, "self/ns"), { recursive: true });
if (!fs.lstatSync(path.join(proc, "self/ns/mnt"), { throwIfNoEntry: false })) fs.symlinkSync("mnt:[fixture]", path.join(proc, "self/ns/mnt"));
const { serveRetentionPass } = await import("./retentionPass");
const { retentionBytes, retentionProcessScan } = await import("./retentionInspection");
await serveRetentionPass({
  scan: async root => {
    const result = retentionProcessScan(root, proc);
    if (mode === "arrival-during-second-current" && fs.readdirSync(root)
      .some(name => name.startsWith(".delegatus-trash-"))) {
      fs.writeFileSync(path.join(directory, "trash-scan-complete"), "complete");
    }
    return result;
  },
  bytes: async root => retentionBytes(root),
  close: async () => {
    if (mode !== "close-pending") return;
    fs.writeFileSync(path.join(directory, "inspection-close-started"), "yes");
    while (!fs.existsSync(path.join(directory, "allow-inspection-close"))) await new Promise(resolve => setTimeout(resolve, 10));
  },
}, mode === "pressure-transition" ? { pressured: () => fs.existsSync(path.join(directory, "pressured")) } : {});
process.exit(0);
