import { attemptReferencesClear } from "./attemptTempFilesystem";
import * as attemptTempFilesystem from "./attemptTempFilesystem";
import fs from "node:fs";
import path from "node:path";
import { discoverAttemptCopies } from "./attemptCopyDiscovery";
import { claimAttemptRetirement } from "@/lib/pipelines/store";

if (process.argv[2] === "--crash-quarantined") {
  const { removeTreeViaTrash, attemptTempJournalPath } = await import("@/lib/tempSweep");
  const directory = process.argv[3]!;
  await removeTreeViaTrash(directory, { journal: attemptTempJournalPath(directory), disposable: true,
    held: () => { process.stdout.write("quarantined\n"); process.exit(0); } });
  process.exit(1);
}

if (process.argv[2] === "--claim-hold") {
  await claimAttemptRetirement(process.argv[3]!, process.argv[4]!);
  process.stdout.write("ready\n");
  for await (const chunk of process.stdin) { void chunk; }
  // Model a process that exits without releasing its durable retirement claim.
  process.exit(0);
}

if (process.argv[2] === "--copy-page") {
  const result = discoverAttemptCopies(process.argv[3]!, process.argv[4]!, Date.now, Date.now() + 10000);
  process.stdout.write(JSON.stringify(result));
  process.exit(0);
}

if (process.argv[2] === "--load") {
  process.stdout.write("ready\n");
  const buffer = Buffer.alloc(1024 ** 2);
  if (process.argv[3] === "io") {
    const fd = fs.openSync(process.argv[4]!, "w+");
    while (true) { fs.writeSync(fd, buffer, 0, buffer.length, 0); fs.fdatasyncSync(fd); }
  } else {
    let sum = 0;
    while (true) { for (let n = 0; n < 1_000_000; n++) sum += Math.sqrt(n); if (!Number.isFinite(sum)) sum = 0; }
  }
}
import { AttemptTempStore, sweepAttemptTemps } from "./attemptTempRetention";
import { sweepEvidenceCopies } from "./attemptEvidenceCopies";
import { attemptTempAuthority, attemptScratchAuthority, backfillAttemptTempRetention, runAttemptTempSweep } from "./attemptTempProduction";
import { runTemporaryDataSweep } from "./temporaryDataProduction";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import * as mutationFence from "./attemptMutationFence";

// Charge a real directory listing to the checkout walk's clock.
function chargeDirectoryReads(costMs: number, directory?: string) {
  let elapsed = 0;
  Object.defineProperty(performance, "now", { value: () => elapsed });
  const reads = fs.promises as unknown as {
    readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]>;
  };
  const readdir = reads.readdir.bind(reads);
  reads.readdir = async (target, options) => {
    const entries = await readdir(target, options);
    if (directory === undefined || target === directory) elapsed += costMs;
    return entries;
  };
}

if (process.argv[2] === "--snapshot-slice") {
  const now = Number(process.argv[3]), mode = process.argv[4], directory = process.argv[5]!;
  const store = new AttemptTempStore();
  const names: string[] = [];
  let elapsed = 0;
  Object.defineProperty(performance, "now", { value: () => elapsed });
  const charge = (name: string) => {
    names.push(name);
    if (mode === "listing" && names.length >= 4) elapsed = 60_000;
  };
  const open = fs.opendirSync;
  fs.opendirSync = (file, options) => {
    const dir = open(file, options);
    if (path.basename(String(file)) === "nested") {
      const read = dir.readSync.bind(dir);
      dir.readSync = () => {
        const entry = read();
        if (entry) charge(entry.name);
        return entry;
      };
    }
    return dir;
  };
  const { spyOn } = await import("bun:test");
  const discovery = await import("./attemptCopyDiscovery");
  const page = discovery.discoverAttemptCopies;
  spyOn(discovery, "discoverAttemptCopies").mockImplementation((...args) => {
    if (path.basename(args[0]) !== "nested") return page(...args);
    let remaining = 5; // Initial deadline check and four records.
    const result = page(args[0], args[1], () => remaining-- > 0 ? 0 : 1, 1);
    result.names.forEach(charge);
    if (!result.done) elapsed = 60_000;
    return result;
  });
  try {
    const result = await sweepAttemptTemps(store, {
      now: () => now, budgetNow: () => elapsed, runBudgetMs: mode === "short" ? 3000 : 40_000,
      scheduledOnly: true, requireExpired: true, availableBytes: () => 400e9, state: async () => "expired",
      authority: async () => ({ state: "expired", expiresAt: now - 1, revision: "fixed", isCurrent: () => true }),
      scan: () => ({ ownNamespace: null, processes: [] }),
      references: async (original, current) => {
        if (original === directory && (mode === "short" || mode === "restored" && current !== original))
          throw new AttemptTempBudgetDeferred("tick deadline exhausted; retry next tick");
        return true;
      },
    });
    process.stdout.write(JSON.stringify({ result, names }) + "\n");
  } finally { store.close(); }
  process.exit(0);
}

if (process.argv[2] === "--legacy-copy-tick") {
  Date.now = () => Number(process.argv[3]);
  const live = process.argv[4];
  const report = await runTemporaryDataSweep({
    scan: () => ({ ownNamespace: null, processes: live ? [{ pid: 41, namespace: null, stamped: false, cwd: live, paths: [live] }] : [] }),
    containerReferences: async () => true,
  }, { ...process.env, LLV_TEMP_SWEEP: "on" });
  process.stdout.write(JSON.stringify(report));
  process.exit(0);
}

if (process.argv[2] === "--production-report") {
  Date.now = () => Number(process.argv[3]);
  const slowCheckout = process.argv.find(arg => arg.startsWith("--slow-checkout="))?.slice("--slow-checkout=".length);
  if (slowCheckout) chargeDirectoryReads(16_000, slowCheckout);
  const resourceRefused = process.argv.find(arg => arg.startsWith("--checkout-budget-root="))?.split("=")[1];
  const live = process.argv.find(arg => arg.startsWith("--live-root="))?.slice("--live-root=".length);
  const heldPid = Number(process.argv.find(arg => arg.startsWith("--held-pid="))?.slice("--held-pid=".length));
  const budgetCheckout = process.argv.find(arg => arg.startsWith("--checkout-window="))?.slice("--checkout-window=".length);
  const fixtureCheckoutListings: string[] = [];
  if (budgetCheckout) {
    const reads = fs.promises as unknown as {
      readdir: (target: fs.PathLike, options: { withFileTypes: true }) => Promise<fs.Dirent[]>;
    };
    const list = reads.readdir.bind(reads);
    reads.readdir = async (target, options) => {
      const file = String(target);
      if (file === budgetCheckout || file.startsWith(budgetCheckout + path.sep)) {
        if (fixtureCheckoutListings.length === 2) throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
        fixtureCheckoutListings.push(path.relative(budgetCheckout, file) || ".");
      }
      return list(target, options);
    };
  }
  const deniedRoot = process.argv.find(arg => arg.startsWith("--deny-quarantine="))?.slice("--deny-quarantine=".length);
  if (deniedRoot) {
    const { spyOn } = await import("bun:test");
    const remove = attemptTempFilesystem.removeAttemptTree;
    spyOn(attemptTempFilesystem, "removeAttemptTree").mockImplementation(async (...args) => {
      const [quarantine, original, , , , , , , settings] = args;
      if (original && quarantine !== original && path.basename(original) === deniedRoot) {
        settings?.mutationStarted?.();
        throw Object.assign(new Error("EACCES: fixture refused a quarantined removal"), { code: "EACCES" });
      }
      return remove(...args);
    });
  }
  const fenceMode = process.argv.find(arg => arg.startsWith("--fixture-mutation-fence="))?.split("=")[1];
  let fixtureMutationFences = 0;
  if (fenceMode) {
    const { spyOn } = await import("bun:test");
    const fence = mutationFence.attemptMutationCurrent;
    spyOn(mutationFence, "attemptMutationCurrent").mockImplementation((watches, validate, budget, authority) => {
      fixtureMutationFences++;
      return fence(watches, validate, fenceMode === "timeout" ? 0 : budget, authority);
    });
  }
  const report = await runAttemptTempSweep({ scan: () => {
    const processes = live ? [{ pid: 41, namespace: null, stamped: false, cwd: live, paths: [live] }] : [];
    if (Number.isSafeInteger(heldPid) && heldPid > 0) {
      const base = `/proc/${heldPid}`;
      const fd = fs.readdirSync(path.join(base, "fd")).flatMap(name => {
        try { const file = fs.readlinkSync(path.join(base, "fd", name)); return path.isAbsolute(file) ? [file] : []; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return []; }
      });
      const cwd = fs.readlinkSync(path.join(base, "cwd"));
      processes.push({ pid: heldPid, namespace: null, stamped: false, cwd, paths: [cwd, ...fd] });
    }
    return { ownNamespace: null, processes };
  },
    ...(process.argv.includes("--fixture-container-inventory")
      ? { availableBytes: () => 412e9, references: (original, current, scan) => {
        if (path.basename(original) === resourceRefused) throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
        return attemptReferencesClear(original, current, scan, async () => true);
      } } : {}) },
    { ...process.env, LLV_TEMP_SWEEP: "on" });
  process.stdout.write(JSON.stringify(budgetCheckout ? { ...report, fixtureCheckoutListings }
    : fenceMode ? { ...report, fixtureMutationFences } : report) + "\n");
  process.exit(0);
}

if (process.argv[2] === "--hold-open") {
  const descriptor = fs.openSync(process.argv[3]!, "r");
  try {
    process.stdout.write("ready\n");
    for await (const chunk of process.stdin) { void chunk; }
  } finally { fs.closeSync(descriptor); }
  process.exit(0);
}

if (process.argv[2] === "--hold") {
  process.stdout.write("ready\n");
  for await (const chunk of process.stdin) { void chunk; /* The parent owns this hold. */ }
  process.exit(0);
}

const store = new AttemptTempStore(process.argv[2]!);
if (process.argv[4] === "backfill") {
  try {
    process.stdout.write(JSON.stringify(await backfillAttemptTempRetention(store, { limit: Number(process.argv[5] ?? 2),
      authority: owner => attemptScratchAuthority(owner, undefined, () => Number(process.argv[3])) })));
  } finally { store.close(); }
  process.exit(0);
}
if (process.argv[4] === "pressure-cursor") {
  try {
    // Each restart reads the durable pass and advances it by 32 roots.
    const pass = store.pressurePass(Number(process.argv[3]))!, page: string[] = [];
    for (let next = store.pressurePassRoot(pass.position); next && page.length < 32; next = store.pressurePassRoot(pass.position)) {
      pass.position = next.seq; page.push(path.basename(next.directory));
    }
    store.savePressurePass(pass);
    process.stdout.write(JSON.stringify(page));
  } finally { store.close(); }
  process.exit(0);
}
if (process.argv[4] === "expired-pressure") {
  // Page cardinality is independent of machine load; deadline behaviour has
  // its own advancing-clock fixtures and real-parent integration tests.
  const monotonic = process.hrtime.bigint(), elapsed = performance.now();
  process.hrtime.bigint = () => monotonic;
  Object.defineProperty(performance, "now", { value: () => elapsed });
}
if (process.argv[4] === "reporting") {
  try {
    const now = Number(process.argv[3]);
    store.refreshReporting(() => now, now + 1000);
    process.stdout.write(JSON.stringify({ retention: store.retention(now), unattributed: store.unattributedCopies() }));
  } finally { store.close(); }
  process.exit(0);
}
if (process.argv[4] === "scheduled-copies") {
  try {
    const now = Number(process.argv[3]), expiresAt = Number(process.argv[5]);
    const report = await sweepEvidenceCopies(store, { now: () => now, state: async () => "closed",
      authority: async () => ({ state: "closed", expiresAt, revision: "fixture", isCurrent: () => true }),
      scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true });
    process.stdout.write(JSON.stringify({ report, retention: store.retention(now) }));
  } finally { store.close(); }
  process.exit(0);
}
if (process.argv[4] === "copies") {
  try {
    const report = await sweepEvidenceCopies(store, { now: () => Number(process.argv[3]), state: async () => "expired",
      scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true });
    process.stdout.write(JSON.stringify(report));
  } finally { store.close(); }
  process.exit(0);
}
try {
  const budgetMode = process.argv[4] === "budget-run" || process.argv[4] === "budget-inventory" || process.argv[4] === "budget-read";
  if (process.argv[4] === "budget-read") chargeDirectoryReads(15_000);
  let now = Number(process.argv[3]);
  const retired = () => {
    if (!budgetMode) return;
    now += process.argv[4] === "budget-run" ? 40_001 : 30_001;
  };
  const repository = path.join(path.dirname(process.argv[2]!), "budget-repository");
  const report = await sweepAttemptTemps(store, {
    now: () => now, runBudgetMs: budgetMode && process.argv[4] === "budget-run" ? 40_000 : undefined,
    availableBytes: () => 1e12,
    ...(process.argv[4] === "production" ? { authority: (owner, inventory) => attemptTempAuthority(owner, inventory, () => now) } : {}),
    maxRoots: process.argv[4] === "expired-pressure" ? 32 : process.argv[4] === "pressure" ? 4 : budgetMode ? 2 : process.argv.includes("--default-budget") ? undefined : 1,
    capBytes: process.argv[4] === "expired-pressure" || process.argv[4] === "pressure" || budgetMode ? 0 : undefined,
    state: async (owner, inventory) => {
      if (process.argv[4] === "production") return (await attemptTempAuthority(owner, inventory, () => now)).state;
      if (process.argv[4] === "budget-inventory" || process.argv[4] === "budget-read") {
        await inventory.targets(repository);
      }
      if (process.argv[4] === "pressure") {
        if (owner.launchId.startsWith("blocked-error")) throw new Error("fixture authority failure");
        return owner.launchId.startsWith("blocked") ? "live" : "closed";
      }
      if (process.argv[4] === "hold-state") {
        process.stdout.write("ready\n");
        for await (const chunk of process.stdin) { void chunk; /* The parent releases this observation. */ }
      }
      return process.argv[4]?.startsWith("expired") ? "expired" : process.argv[4] === "closed" ? "closed" : process.argv[4] === "live" ? "live" : process.argv[4] === "orphan" ? "orphan" : "settled";
    }, scan: () => ({ ownNamespace: null, processes: [] }),
    references: (original, current, scan) => attemptReferencesClear(original, current, scan, async () => true),
    onRetired: retired,
  });
  process.stdout.write(JSON.stringify(report));
} finally { store.close(); }
