import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { removeTreeWithinAttemptBudget } from "./attemptTempRemoval";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { AttemptTempStore, DEFAULT_ATTEMPT_TEMP_CAP_BYTES, sweepAttemptTemps } from "./attemptTempRetention";
import { attemptTempAuthority } from "./attemptTempProduction";
import { finishedLane } from "./attemptTempRetention.testSupport";
import { savePipelines } from "../pipelines/store";
import { admitAttemptRetirement, assertPipelineNotRetiring, hasAttemptRetirementClaim } from "../pipelines/retirementClaim";
import { captureProcessIdentity } from "../processIdentity";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { attemptTempJournalPath, finishTreeTrash, removeTreeViaTrash } from "@/lib/tempSweep";

const NOW = Date.parse("2035-01-15T00:00:00Z"), GiB = 1024 ** 3, roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-size-")); roots.push(root);
  const store = new AttemptTempStore(path.join(root, "attempt-temp.sqlite"));
  const make = (n: number, bytes: number, pipelineId: string | null = null) => {
    const directory = path.join(root, `llv-stage-${String(n).padStart(3, "0")}`); fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "data"), "payload");
    store.register({ directory, pipelineId, launchId: "finished", retainUntilClose: false, createdAt: NOW - 10_000 + n });
    store.measure(directory, bytes); return directory;
  };
  const options = { now: () => NOW, scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true };
  return { root, store, make, options };
}

const exited = { pid: 2147483646, startIdentity: "exited" };
const claimFile = (id: string) => statePath("attempt-retirements", createHash("sha256").update(id).digest("hex") + ".json");

test.each(["original", "orphan"])("sweeping a sibling preserves a prior %s without a journal", async kind => {
  const f = fixture(), id = "siblings-" + kind, first = f.make(0, 4096, id), second = f.make(1, 4096, id);
  try {
    admitAttemptRetirement(id, first, "before", exited);
    f.store.forget(first);
    const retained = kind === "original" ? first : path.join(f.root, ".delegatus-trash-llv-stage-000-interrupted");
    if (retained !== first) fs.renameSync(first, retained);
    const write = () => assertPipelineNotRetiring(id, () => "changed");
    expect(write).toThrow("retirement pending");
    const report = await sweepAttemptTemps(f.store, { ...f.options, state: async () => "expired" });
    expect(report.removed).toBe(1);
    expect(fs.existsSync(second)).toBeFalse();
    expect(write).toThrow("retirement pending");
    expect(JSON.parse(fs.readFileSync(claimFile(id), "utf8")).directories).toEqual([first]);
    expect(fs.readFileSync(path.join(retained, "data"), "utf8")).toBe("payload");
  } finally { f.store.close(); fs.rmSync(claimFile(id), { force: true }); }
});

test("settled refusals release only their own original across overlapping admissions", () => {
  const f = fixture(), id = "refused", first = f.make(0, 4096, id), second = f.make(1, 4096, id);
  try {
    const owner = captureProcessIdentity(process.pid);
    const releaseFirst = admitAttemptRetirement(id, first, "before", owner);
    const releaseSecond = admitAttemptRetirement(id, second, "before", owner);
    releaseFirst();
    expect(() => assertPipelineNotRetiring(id, () => "changed")).toThrow("retirement pending");
    expect(JSON.parse(fs.readFileSync(claimFile(id), "utf8")).directories).toEqual([second]);
    releaseSecond();
    assertPipelineNotRetiring(id, () => "changed");
    expect(hasAttemptRetirementClaim(id)).toBeFalse();
    for (const root of [first, second]) expect(fs.readFileSync(path.join(root, "data"), "utf8")).toBe("payload");
  } finally { f.store.close(); fs.rmSync(claimFile(id), { force: true }); }
});

test.each(["pending", "settled", "orphan", "replaced", "unreadable"])("a live remover hands off after release with a %s quarantine", async kind => {
  const f = fixture(), id = "handoff-" + kind, first = f.make(0, 4096, id);
  const journal = attemptTempJournalPath(first), owner = captureProcessIdentity(process.pid);
  try {
    const release = admitAttemptRetirement(id, first, "before", owner);
    await expect(removeTreeViaTrash(first, { journal, disposable: true, held: () => false,
      remove: async (_trash, started) => { started(); throw new Error("interrupted"); } })).rejects.toThrow("interrupted");
    release();
    expect(() => assertPipelineNotRetiring(id, () => "changed")).toThrow("retirement pending");
    const trash = JSON.parse(fs.readFileSync(journal, "utf8")).trash;
    f.store.forget(first);
    const replacement = path.join(f.root, "replacement");
    if (kind === "replaced") fs.mkdirSync(replacement);
    if (kind === "settled" || kind === "replaced" || kind === "unreadable")
      expect(await finishTreeTrash(journal, () => false, undefined, undefined, true)).toBeTrue();
    if (kind === "replaced") fs.renameSync(replacement, first);
    if (kind === "orphan") fs.unlinkSync(journal);
    if (kind === "unreadable") fs.writeFileSync(journal, "{");

    const sibling = f.make(1, 4096, id);
    const releaseSibling = admitAttemptRetirement(id, sibling, "before", owner);
    expect(() => admitAttemptRetirement(id, first, "before", captureProcessIdentity(process.ppid))).toThrow("retirement pending");
    releaseSibling();
    expect(hasAttemptRetirementClaim(id)).toBe(kind !== "settled");

    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
      f.store.filename, String(NOW), "expired"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit).toBe(0);
    expect(err).not.toContain("retirement pending");
    expect(JSON.parse(out)).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(sibling)).toBeFalse();
    expect(hasAttemptRetirementClaim(id)).toBe(kind !== "settled");
    if (kind !== "settled") {
      expect(() => assertPipelineNotRetiring(id, () => "changed")).toThrow("retirement pending");
      expect(fs.existsSync(journal)).toBe(kind === "pending" || kind === "unreadable");
      if (kind === "replaced") expect(fs.existsSync(first)).toBeTrue();
      if (kind === "pending" || kind === "orphan") expect(fs.readFileSync(path.join(trash, "data"), "utf8")).toBe("payload");
    }
  } finally { f.store.close(); fs.rmSync(claimFile(id), { force: true }); }
});

test.each(["native", "legacy", "settled"])("writer checks native trash after journal loss (%s)", async kind => {
  const f = fixture(), id = "native-" + kind, directory = f.make(0, 4096, id);
  const journal = attemptTempJournalPath(directory);
  try {
    admitAttemptRetirement(id, directory, "before", exited);
    if (kind === "legacy") fs.writeFileSync(claimFile(id), JSON.stringify({ directories: [directory], owner: exited, revision: "before" }));
    if (kind === "settled") {
      expect(await removeTreeViaTrash(directory, { journal, disposable: true, held: () => false })).toBeTrue();
      // An unrelated native claim in this namespace does not own our inode.
      fs.mkdirSync(path.join(f.root, ".delegatus-trash-claim-0-0-unrelated"));
      expect(fs.existsSync(journal)).toBeFalse();
      assertPipelineNotRetiring(id, () => "changed");
      expect(hasAttemptRetirementClaim(id)).toBeFalse();
      return;
    }
    await expect(removeTreeViaTrash(directory, { journal, disposable: true, held: () => false,
      remove: (trash, started) => removeTreeWithinAttemptBudget(trash, started, () => {
        fs.unlinkSync(journal);
        throw new Error("runner interrupted");
      }) })).rejects.toThrow("runner interrupted");
    const native = fs.readdirSync(f.root).find(name => name.startsWith(".delegatus-trash-claim-"))!;
    expect(() => assertPipelineNotRetiring(id, () => "changed")).toThrow("retirement pending");
    expect(fs.readFileSync(path.join(f.root, native, "data"), "utf8")).toBe("payload");
    expect(hasAttemptRetirementClaim(id)).toBeTrue();
  } finally { f.store.close(); fs.rmSync(claimFile(id), { force: true }); }
});

test.each(["writer", "sweep", "redirected"])("empty intent retains the registered ancestor binding (%s)", async kind => {
  const f = fixture(), id = "alias-" + kind;
  const alias = path.join(f.root, "alias"), physical = path.join(f.root, "physical");
  const directory = path.join(alias, "cache", "llv-stage-config-alias"), journal = attemptTempJournalPath(directory);
  try {
    fs.mkdirSync(physical);
    fs.symlinkSync(physical, alias, "junction");
    fs.mkdirSync(directory, { recursive: true });
    f.store.register({ directory, pipelineId: id, launchId: "finished", retainUntilClose: false, createdAt: NOW - 1000 });
    f.store.measure(directory, 4096);
    admitAttemptRetirement(id, directory, "before", exited);
    await expect(removeTreeViaTrash(directory, { journal, disposable: true, held: () => false,
      remove: async (trash, started) => {
        started();
        fs.rmSync(trash, { recursive: true });
        throw new Error("lost receipt");
      } })).rejects.toThrow("lost receipt");
    if (kind === "redirected") {
      const replacement = path.join(f.root, "replacement");
      fs.mkdirSync(path.join(replacement, "cache"), { recursive: true });
      fs.unlinkSync(alias);
      fs.symlinkSync(replacement, alias, "junction");
      expect(() => assertPipelineNotRetiring(id, () => "changed")).toThrow("retirement pending");
      const original = path.join(physical, "cache", path.basename(journal));
      fs.copyFileSync(original, journal);
      await sweepAttemptTemps(f.store, { ...f.options, state: async () => "expired" });
      expect(() => assertPipelineNotRetiring(id, () => "changed")).toThrow("retirement pending");
      expect(fs.existsSync(original)).toBeTrue();
      expect(fs.existsSync(journal)).toBeTrue();
      return;
    }
    if (kind === "sweep") {
      const report = await sweepAttemptTemps(f.store, { ...f.options, state: async () => "expired" });
      expect(report.errors).toBe(0);
      expect(f.store.has(directory)).toBeFalse();
    }
    assertPipelineNotRetiring(id, () => "changed");
    expect(fs.existsSync(journal)).toBeFalse();
    expect(hasAttemptRetirementClaim(id)).toBeFalse();
  } finally { f.store.close(); fs.rmSync(claimFile(id), { force: true }); }
});

test.each(["writer", "sweep"])("the %s recovers a dead remover's empty journal", async recovery => {
  const f = fixture(), id = "lost-" + recovery, directory = f.make(0, 4096, id);
  const journal = attemptTempJournalPath(directory);
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import fs from "node:fs";
      import { admitAttemptRetirement } from "./src/lib/pipelines/retirementClaim";
      import { captureProcessIdentity } from "./src/lib/processIdentity";
      import { removeTreeViaTrash, attemptTempJournalPath } from "./src/lib/tempSweep";
      const directory = process.env.REMOVE_ROOT;
      admitAttemptRetirement(process.env.REMOVE_LANE, directory, "before", captureProcessIdentity(process.pid));
      await removeTreeViaTrash(directory, { journal: attemptTempJournalPath(directory), disposable: true,
        held: () => false, remove: async (trash, started) => {
          started();
          fs.rmSync(trash, { recursive: true });
          process.exit(0);
        } });
      process.exit(1);
    `], { env: { ...process.env, REMOVE_ROOT: directory, REMOVE_LANE: id }, stdout: "pipe", stderr: "pipe" });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ exit, out, err }).toEqual({ exit: 0, out: "", err: "" });
    expect(hasAttemptRetirementClaim(id)).toBeTrue();
    expect(fs.existsSync(directory)).toBeFalse();
    expect(fs.existsSync(JSON.parse(fs.readFileSync(journal, "utf8")).trash)).toBeFalse();
    if (recovery === "writer") {
      f.store.forget(directory);
      assertPipelineNotRetiring(id, () => "changed");
    } else {
      const report = await sweepAttemptTemps(f.store, { ...f.options, state: async () => "expired" });
      expect(report.errors).toBe(0);
      expect(f.store.has(directory)).toBeFalse();
    }
    expect(fs.existsSync(journal)).toBeFalse();
    expect(hasAttemptRetirementClaim(id)).toBeFalse();
  } finally { f.store.close(); }
});

test("a deadline after physical removal leaves no journal or claim", async () => {
  const f = fixture(), id = "late-deadline", directory = f.make(0, 4096, id);
  try {
    const report = await sweepAttemptTemps(f.store, { ...f.options, state: async () => "expired",
      remove: async (trash, _eligible, _dispatch, started) => {
        started();
        fs.rmSync(trash, { recursive: true });
        throw new AttemptTempBudgetDeferred("tick deadline exhausted during recursive removal");
      } });
    expect(report.deferred).toBe(1);
    expect(fs.existsSync(directory)).toBeFalse();
    expect(fs.existsSync(attemptTempJournalPath(directory))).toBeFalse();
    expect(hasAttemptRetirementClaim(id)).toBeFalse();
  } finally { f.store.close(); }
});

test.each(["live", "unknown", "invalid-owner", "original", "trash", "claimed", "unreadable", "link", "wrong-binding", "orphan-trash", "no-intent"])(
  "an uncertain retirement keeps its claim and payload (%s)", async scenario => {
    const f = fixture(), id = "pending-" + scenario, directory = f.make(0, 4096, id);
    const journal = attemptTempJournalPath(directory);
    const owner = scenario === "live" ? captureProcessIdentity(process.ppid)
      : scenario === "unknown" ? { pid: process.pid, startIdentity: null }
      : { pid: scenario === "invalid-owner" ? 0 : 2147483646, startIdentity: "exited" };
    admitAttemptRetirement(id, directory, "before", owner);
    try {
      let retained = directory;
      if (scenario !== "no-intent") {
        await expect(removeTreeViaTrash(directory, { journal, disposable: true, held: () => false,
          remove: async (trash, started) => {
            started();
            const row = JSON.parse(fs.readFileSync(journal, "utf8"));
            if (scenario === "trash" || scenario === "orphan-trash") retained = trash;
            else if (scenario === "original") fs.renameSync(trash, directory);
            else if (scenario === "claimed") {
              retained = path.join(f.root, ".delegatus-trash-claim-" + row.identity.replace(":", "-") + "-pending");
              fs.renameSync(trash, retained);
            } else fs.rmSync(trash, { recursive: true });
            if (scenario === "orphan-trash") fs.unlinkSync(journal);
            if (scenario === "unreadable") fs.writeFileSync(journal, "{");
            if (scenario === "link") { fs.unlinkSync(journal); fs.symlinkSync(directory, journal); }
            if (scenario === "wrong-binding") fs.writeFileSync(journal, JSON.stringify({ ...row, directory: directory + "-other" }));
            throw new Error("interrupted");
          } })).rejects.toThrow("interrupted");
      }
      expect(() => assertPipelineNotRetiring(id, () => "changed")).toThrow("retirement pending");
      if (["live", "unknown", "invalid-owner"].includes(scenario)) {
        const report = await sweepAttemptTemps(f.store, { ...f.options, state: async () => "expired" });
        expect(report.outcomes[0]?.reason).toContain("retirement pending");
      }
      expect(hasAttemptRetirementClaim(id)).toBeTrue();
      if (scenario !== "no-intent" && scenario !== "orphan-trash") expect(fs.lstatSync(journal)).toBeDefined();
      if (["original", "trash", "claimed", "orphan-trash", "no-intent"].includes(scenario))
        expect(fs.readFileSync(path.join(retained, "data"), "utf8")).toBe("payload");
    } finally { f.store.close(); fs.rmSync(claimFile(id), { force: true }); }
  });

test.each([false, true])("the largest root beyond 32 small roots leads the sweep (pressure=%s)", async pressure => {
  const f = fixture();
  for (let i = 0; i < 40; i++) f.make(i, 4096);
  const largest = f.make(40, GiB);
  try {
    const report = await sweepAttemptTemps(f.store, { ...f.options, maxRoots: 1, capBytes: pressure ? 0 : 100 * GiB,
      availableBytes: () => 200 * GiB, state: async () => "live" });
    expect(report.outcomes[0]?.directory).toBe(largest); expect(report.removed).toBe(0);
  } finally { f.store.close(); }
});

test("pressure prioritizes two largest roots across the cursor page", async () => {
  const f = fixture();
  const largest = f.make(0, 2 * GiB);
  for (let i = 1; i < 1029; i++) f.make(i, 4096);
  const nextLargest = f.make(1029, GiB);
  try {
    const report = await sweepAttemptTemps(f.store, { ...f.options, capBytes: 0, maxRoots: 2,
      availableBytes: () => 1, state: async () => "live" });
    expect(report.outcomes.map(row => row.directory)).toEqual([largest, nextLargest]);
  } finally { f.store.close(); }
});

test("routine scratch expiry keeps its per-tick budget below the reserve without starting a pressure pass", async () => {
  const f = fixture(), lane = finishedLane(f.root, "2035-01-12T00:00:00Z");
  const due = Array.from({ length: 6 }, (_, i) => f.make(i, 4096, lane.id));
  try {
    savePipelines([lane]);
    for (const directory of due) f.store.retainRoot(directory, NOW - 1000);
    const report = await sweepAttemptTemps(f.store, {
      ...f.options, availableBytes: () => 1, scheduledOnly: true, requireExpired: true, maxRoots: 4,
      state: async () => "expired", authority: async () => ({
        state: "expired", expiresAt: NOW - 1000, revision: "fixture", isCurrent: () => true,
      }),
    });
    expect(report).toMatchObject({ lowSpace: true, pressure: false, pass: null, rootPageLimit: 4, checked: 4, removed: 4, errors: 0 });
    expect(due.filter(directory => fs.existsSync(directory))).toHaveLength(2);
    expect(f.store.activePressurePass()).toBeNull();
  } finally { f.store.close(); }
});

test.each(["missing", "unmoved", "replaced", "journal", "dry-run"])("recovery handles a %s trash intent without removing a root", scenario => {
  const f = fixture();
  fs.mkdirSync(path.join(f.root, "scratch"));
  const directory = f.make(0, 4096);
  try {
    f.store.queueTrashIntent(directory, f.store.owner(directory)!.identity);
    if (scenario === "missing") fs.rmSync(directory, { recursive: true });
    if (scenario === "replaced") {
      fs.renameSync(directory, directory + "-previous");
      fs.mkdirSync(directory);
    }
    const journal = attemptTempJournalPath(directory);
    if (scenario === "journal") fs.writeFileSync(journal, "unreadable journal");
    const preview = scenario === "dry-run";
    f.store.recoverTrash(() => NOW, NOW + 1000, () => NOW, false, preview);
    expect(f.store.recoveredTrash(directory)).toBe(scenario !== "missing" && scenario !== "unmoved");
    expect(fs.existsSync(directory)).toBe(scenario !== "missing");
    expect(fs.existsSync(journal)).toBe(scenario === "journal");
  } finally { f.store.close(); }
});

test.each(["closed", "completed", "running", "paused", "needs_decision"] as const)("disk pressure below the configured cap protects %s lane ownership", async state => {
  const f = fixture(), pipeline = finishedLane(f.root, "2035-01-14T00:00:00Z");
  pipeline.state = state; savePipelines([pipeline]);
  const directory = f.make(0, 80 * GiB, pipeline.id);
  try {
    f.store.release(directory);
    const authority = (owner: Parameters<typeof attemptTempAuthority>[0]) => attemptTempAuthority(owner, undefined, () => NOW);
    const report = await sweepAttemptTemps(f.store, { ...f.options, availableBytes: () => 75 * GiB,
      authority, state: async owner => (await authority(owner)).state });
    expect(report.configuredCapBytes).toBe(DEFAULT_ATTEMPT_TEMP_CAP_BYTES);
    expect(report.capBytes).toBe(77.5 * GiB); expect(report.pressure).toBeTrue();
    expect(report.lowSpace).toBeFalse(); expect(report.errors).toBe(0);
    const finished = state === "closed" || state === "completed";
    expect(report.removed).toBe(finished ? 1 : 0); expect(fs.existsSync(directory)).toBe(!finished);
  } finally { f.store.close(); }
});

test("a reopened lane after an awaited reference read cannot be deleted under pressure", async () => {
  const f = fixture(), pipeline = finishedLane(f.root, "2035-01-14T00:00:00Z"); savePipelines([pipeline]);
  const directory = f.make(0, 80 * GiB, pipeline.id);
  let reads = 0;
  try {
    const authority = (owner: Parameters<typeof attemptTempAuthority>[0]) => attemptTempAuthority(owner, undefined, () => NOW);
    const report = await sweepAttemptTemps(f.store, { ...f.options, availableBytes: () => 75 * GiB,
      authority, state: async owner => (await authority(owner)).state,
      references: async () => { if (++reads === 1) { pipeline.state = "paused"; savePipelines([pipeline]); } return true; } });
    expect(reads).toBeGreaterThan(0); expect(report.removed).toBe(0);
    expect(fs.readFileSync(path.join(directory, "data"), "utf8")).toBe("payload");
  } finally { f.store.close(); }
});

test("a failed free-space observation reports the failure and keeps the configured cap", async () => {
  const f = fixture(); f.make(0, 4096);
  try {
    const report = await sweepAttemptTemps(f.store, { ...f.options, availableBytes: () => { throw new Error("fixture statfs refusal"); }, state: async () => "live" });
    expect(report.capBytes).toBe(DEFAULT_ATTEMPT_TEMP_CAP_BYTES); expect(report.pressure).toBeFalse();
    expect(report.spaceError).toContain("fixture statfs refusal"); expect(report.removed).toBe(0);
  } finally { f.store.close(); }
});
