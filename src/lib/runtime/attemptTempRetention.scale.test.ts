import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { attemptProcessReferencesClear, type RetainedCheckoutReads } from "./attemptTempFilesystem";
import { AttemptTempStore, sweepAttemptTemps } from "./attemptTempRetention";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";

// Run the same fixture against either tree. Count allocated payload blocks
// after checking every survivor. Metadata and concurrent disk traffic are
// excluded. The process CPU clock excludes children, so add waited-for
// children (including find and the recursive remover) from Linux procfs.
function cpu() {
  const usage = process.cpuUsage();
  const stat = fs.readFileSync("/proc/self/stat", "utf8").split(") ").at(-1)!.split(" ");
  return (usage.user + usage.system) / 1e6 + (Number(stat[13]) + Number(stat[14])) / 100;
}

const campaign = process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK === "1";
test.skipIf(process.platform !== "linux")("expiry drains an isolated mix of large, protected and broken roots", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "expiry-scale-")));
  const previous = process.env.LLV_STATE_DIR;
  const state = process.env.LLV_STATE_DIR = path.join(root, "state");
  const scratch = path.join(state, "scratch"), checkout = path.join(root, "checkout");
  const count = campaign ? 2000 : 40;
  const store = new AttemptTempStore();
  const large = Buffer.alloc(campaign ? 16 * 1024 ** 2 : 256 * 1024, 17);
  let now = Date.UTC(2035, 0, 15);
  try {
    const idleStart = cpu();
    const idle = await sweepAttemptTemps(store, { scheduledOnly: true, now: () => now,
      availableBytes: () => 400e9, scan: () => ({ ownNamespace: null, processes: [] }), state: async () => "live" });
    const idleSeconds = cpu() - idleStart;
    expect(idle.checked).toBe(0);
    fs.mkdirSync(scratch, { recursive: true });
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    for (let n = 0; n < (campaign ? 512 : 8); n++) fs.mkdirSync(path.join(checkout, String(n)));
    const roots = Array.from({ length: count }, (_, n) => {
      const directory = path.join(scratch, "llv-stage-" + String(n).padStart(6, "0"));
      const file = path.join(directory, "payload");
      fs.mkdirSync(directory);
      fs.writeFileSync(file, n % 100 === 4 ? large : large.subarray(0, 65536));
      const kind = n % 40;
      if (kind === 1) fs.mkdirSync(path.join(directory, ".git"));
      const bytes = fs.statSync(file).blocks * 512;
      store.register({ directory, launchId: String(n), pipelineId: "finished", retainUntilClose: false, createdAt: now - 86400000 });
      store.retainRoot(directory, now - 1);
      store.measure(directory, bytes, now);
      return { file, kind, bytes };
    });
    const retained: RetainedCheckoutReads = new Map();
    const eligible = roots.filter(row => row.kind > 2);
    const total = eligible.reduce((sum, row) => sum + row.bytes, 0);
    const started = cpu();
    let passes = 0, removed = 0;
    const reasons: Record<string, number> = {};
    while (passes < Math.ceil(count / 32) + 2 && removed < eligible.length) {
      // The first pass of every four sees rewritten browser arguments.
      const browser = passes % 4 === 0 ? [checkout + "/browser --type=renderer --flags=" + "a".repeat(400)] : [];
      passes++;
      const result = await sweepAttemptTemps(store, {
        now: () => now, budgetNow: () => performance.now(), availableBytes: () => 400e9,
        scheduledOnly: true, requireExpired: true, checkoutProgress: store, checkoutReads: retained,
        state: async () => "expired",
        authority: async owner => ({ state: "expired", revision: "fixed", isCurrent: () => true,
          checkout: Number(owner.launchId) % 40 === 2 ? path.join(root, "absent") : checkout }),
        scan: ([original]) => ({ ownNamespace: null, processes: [{ pid: 41, namespace: null, stamped: false,
          paths: Number(original!.slice(-6)) % 40 === 0 ? [original!] : browser }] }),
        references: async (original, current, scan) => attemptProcessReferencesClear(original, current, scan),
      });
      for (const row of result.outcomes) reasons[row.reasonCode] = (reasons[row.reasonCode] ?? 0) + 1;
      removed += result.removed;
      now += 60_000;
    }
    const seconds = cpu() - started;
    const remaining = eligible.filter(row => fs.existsSync(row.file));
    const freed = total - remaining.reduce((sum, row) => sum + row.bytes, 0);
    expect(roots.filter(row => row.kind <= 2).every(row => fs.existsSync(row.file))).toBeTrue();
    expect(fs.readdirSync(scratch).filter(name => name.startsWith(".delegatus-trash"))).toEqual([]);
    console.log(JSON.stringify({ count, passes, removed, total, freed, seconds, perGB: seconds * 1e9 / freed, idleSeconds, reasons }));
    expect(idleSeconds).toBeLessThan(0.5);
    expect(removed).toBe(eligible.length);
    expect(freed).toBe(total);
  } finally {
    store.close();
    closeAgentRegistryForTests();
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 600_000);
