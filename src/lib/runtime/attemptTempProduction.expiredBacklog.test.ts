import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { pipelineIdentity, savePipelines } from "@/lib/pipelines/store";
import type { ProcessScan } from "@/lib/tempSweep";
import { ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS } from "./attemptScratchPolicy";
import * as attemptTempFilesystem from "./attemptTempFilesystem";
import { attemptReferencesClear } from "./attemptTempFilesystem";
import { runAttemptTempSweep } from "./attemptTempProduction";
import { WORK_TICK } from "./attemptTempProduction.testSupport";
import { AttemptTempStore, EXPIRED_HOLD_RETRY_MS } from "./attemptTempRetention";
import { finishedLane, nameInReport } from "./attemptTempRetention.testSupport";
import { plantKeepMarker, removeKeepMarkers } from "./keepMarker.testSupport";

afterEach(() => { removeKeepMarkers(); });

/** The page of one pass. */
const PAGE = 32;
const PASS_MS = 90_000;
const HOUR = 3600_000;

/** Failures the ledger of a large installation had recorded on expired roots. */
const recordedFailures = [
  "mutation_fence_budget", "mutation_fence_budget", "permission_budget", "checkout_budget",
  ...Array<string>(5).fill("ENAMETOOLONG: name too long, lstat"), ...Array<string>(8).fill("process cwd is not a directory: /gone"),
  ...Array<string>(60).fill("root_budget"),
];

/** A ledger with the shape measured on a large installation: `total` roots, of
 * which `expired` are past their retention. Sizes and failures are recorded
 * values; each tree holds a few bytes. Two unfinished lanes, one running and
 * one paused, keep checkouts another writer is busy in. */
function seedBacklog(root: string, total: number, expired: number) {
  const store = new AttemptTempStore(), scratch = statePath("scratch");
  const finished = finishedLane(root, new Date(WORK_TICK - 3 * 24 * HOUR).toISOString());
  const young = { ...finished, ...pipelineIdentity("young-lane", finished.task, root), id: "young-lane", closedAt: new Date(WORK_TICK - HOUR).toISOString() };
  const open = (["running", "paused"] as const).map(state => {
    const id = `${state}-lane`, lane = { ...finished, ...pipelineIdentity(id, finished.task, root), id, state, closedAt: null,
      pausedState: state === "paused" ? "running" as const : null, checkoutVerified: true as const,
      cursor: { stageId: "build", state: "pending" as const, input: null, activatedBy: null } };
    for (const name of [".git", "src", "node_modules/.bin", "build"]) fs.mkdirSync(path.join(lane.worktreeDir!, name), { recursive: true });
    return lane;
  });
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  savePipelines([finished, young, ...open]);
  fs.mkdirSync(scratch, { recursive: true });
  const directories = Array.from({ length: total }, (_, index) => path.join(scratch, `llv-stage-${String(index).padStart(6, "0")}`));
  const created = (index: number) => WORK_TICK - (index < expired ? 10 * 24 : 2) * HOUR;
  for (const directory of directories) {
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.writeFileSync(path.join(directory, "payload"), "fixture");
  }
  store.register(...directories.map((directory, index) => ({ directory, pipelineId: index < expired ? finished.id : young.id,
    launchId: `fixture-launch-${index}`, retainUntilClose: true, createdAt: created(index) })));
  for (const [index, directory] of directories.entries()) {
    const overdue = index < expired;
    // Most roots are small, a few hold gigabytes, and some were never measured.
    if (index % 40 !== 7) store.measure(directory, overdue && index % 100 === 3 ? 3_200_000_000 : 19_000_000, WORK_TICK);
    store.retainRoot(directory, Date.parse((overdue ? finished : young).closedAt!) + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
    const failure = overdue ? recordedFailures[index - 50] : undefined;
    if (failure) store.rootFailure(directory, failure);
  }
  return { store, directories, checkouts: open.map(lane => lane.worktreeDir!) };
}

async function drainBacklog(total: number, expired: number, inspect: (f: ReturnType<typeof seedBacklog> & {
  lines: string[]; pass: () => Promise<NonNullable<Awaited<ReturnType<typeof runAttemptTempSweep>>>>; advance: (ms: number) => void;
  processes: ProcessScan["processes"]; between: { run?: () => void } }) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-expired-backlog-")), previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  let now = WORK_TICK, store: AttemptTempStore | undefined, writes = 0;
  const lines: string[] = [];
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const log = spyOn(console, "log").mockImplementation((...args) => { lines.push(args.map(String).join(" ")); });
  try {
    const seeded = seedBacklog(path.join(root, "repo"), total, expired);
    store = seeded.store;
    const processes: ProcessScan["processes"] = [], between: { run?: () => void } = {};
    // Agents, builds and tests keep writing ordinary files in their checkouts
    // while a pass works. None of those files is a link to scratch.
    const busy = () => {
      for (const checkout of seeded.checkouts) {
        fs.writeFileSync(path.join(checkout, "build", `chunk-${writes++}`), "");
        fs.rmSync(path.join(checkout, "build", `chunk-${writes - 5}`), { force: true });
      }
      between.run?.();
    };
    const pass = async () => {
      lines.length = 0;
      const report = await runAttemptTempSweep({ availableBytes: () => 412e9,
        scan: () => { busy(); return { ownNamespace: null, processes }; },
        references: (original, current, scan) => attemptReferencesClear(original, current, scan, async () => true),
      }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on", LLV_ATTEMPT_TEMP_CAP_BYTES: "1e12" });
      now += PASS_MS;
      return report!;
    };
    await inspect({ ...seeded, lines, pass, processes, between, advance: ms => { now += ms; } });
  } finally {
    clock.mockRestore(); log.mockRestore(); store?.close(); closeAgentRegistryForTests();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test.skipIf(process.platform !== "linux")("an expired backlog clears a full page per pass while checkouts are busy and holds stay", async () => {
  // The measured ledger takes many minutes; the benchmark run drains all of it.
  const [total, expired] = process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK === "1" ? [3600, 1235] : [600, 160];
  await drainBacklog(total, expired, async ({ store, directories, checkouts, lines, pass, processes, advance }) => {
    const overdue = directories.slice(0, expired), young = directories.slice(expired);
    // Holds: a live process, links from a running and a paused lane's
    // checkout, an operator's marker and a picture a report names.
    const [live, running, paused, marked, reported] = overdue as [string, string, string, string, string];
    processes.push({ pid: 2_000_000_001, namespace: null, stamped: false, cwd: live, paths: [live] });
    fs.symlinkSync(path.join(running, "payload"), path.join(checkouts[0]!, "node_modules/.bin/tool"));
    fs.symlinkSync(paused, path.join(checkouts[1]!, "cache"));
    plantKeepMarker(path.join(marked, ".delegatus-keep"));
    fs.writeFileSync(path.join(reported, "frame.png"), "picture"); nameInReport(path.join(reported, "frame.png"));
    const held = [live, running, paused, marked, reported];
    // One root refuses its removal twice; the pages behind it keep moving.
    const failing = overdue[40]!, remove = attemptTempFilesystem.removeAttemptTree;
    let failures = 0;
    const refused = spyOn(attemptTempFilesystem, "removeAttemptTree").mockImplementation(async (...args) => {
      if (args[1] === failing && failures++ < 2) throw Object.assign(new Error("ENAMETOOLONG: name too long, lstat"), { code: "ENAMETOOLONG" });
      return remove(...args);
    });
    for (const directory of overdue.slice(140, 148)) fs.rmSync(directory, { recursive: true });
    try {
      const removable = overdue.filter(directory => !held.includes(directory) && directory !== failing);
      let passes = 0, first: Awaited<ReturnType<typeof pass>> | undefined;
      const bound = Math.ceil(expired / PAGE) + 1;
      while (passes < bound && removable.some(directory => store.has(directory))) {
        const report = await pass();
        first ??= report; passes++;
        // A pass that spends its page on the expired never reaches the young.
        expect(report.outcomes.some(row => young.includes(row.directory))).toBeFalse();
        // The line names what is left, and why each kept root stayed.
        const left = overdue.filter(directory => store.has(directory));
        expect(report.expiredRemaining.roots).toBe(left.length);
        expect(report.expiredRemaining.bytes).toBe(left.reduce((sum, directory) => sum + store.owner(directory)!.bytes, 0));
        expect(lines.at(-1)).toContain(`${left.length} expired roots remain (${report.expiredRemaining.bytes} bytes)`);
        const kept = report.outcomes.filter(row => row.disposition !== "removed" && row.reasonCode !== "root_missing");
        expect(Object.values(report.keptReasons).flatMap(rows => Object.values(rows)).reduce((sum, row) => sum + row.count, 0)).toBe(kept.length);
        for (const row of kept) expect(lines.at(-1)).toContain(row.reasonCode);
      }
      if (process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK === "1") process.stderr.write(JSON.stringify({ fixture: "expired-backlog", passes, bound,
        firstPass: { checked: first!.checked, removed: first!.removed, ms: first!.durationMs, reasons: first!.outcomes.map(row => row.reasonCode).slice(0, 8) } }) + "\n");
      expect(removable.filter(directory => store.has(directory) || fs.existsSync(directory))).toHaveLength(0);
      expect(passes).toBeLessThanOrEqual(bound);
      expect(held.filter(directory => !fs.existsSync(path.join(directory, "payload")))).toEqual([]);
      expect(young.every(directory => store.has(directory) && fs.existsSync(directory))).toBeTrue();
      // The failed root was kept, waited out its retry and is served then.
      expect(fs.existsSync(failing)).toBeTrue();
      for (let retry = 0; retry < 2; retry++) { advance(EXPIRED_HOLD_RETRY_MS); await pass(); }
      expect(fs.existsSync(failing)).toBeFalse();
      expect(held.filter(directory => !fs.existsSync(path.join(directory, "payload")))).toEqual([]);
    } finally { refused.mockRestore(); }
  });
}, process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK === "1" ? 1_800_000 : 280_000);

/** One expired root and two running lanes, `a` read before `b`. A directory
 * appears in `b` at every process scan of the removal, and a link to the root
 * appears in `a` while the sweep reads the `turn`-th of them. */
async function linkDuringRemoval(turn: number) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "retention-late-link-"))), previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK), log = spyOn(console, "log").mockImplementation(() => {});
  let store: AttemptTempStore | undefined;
  const list = fs.readdirSync;
  let reads: { mockRestore(): void } | undefined;
  try {
    const repository = path.join(root, "repo"); fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
    const finished = finishedLane(repository, new Date(WORK_TICK - 3 * 24 * HOUR).toISOString());
    const open = ["lane-a", "lane-b"].map(id => ({ ...finished, ...pipelineIdentity(id, finished.task, repository), id, state: "running" as const, closedAt: null,
      pausedState: null, checkoutVerified: true as const, cursor: { stageId: "build", state: "pending" as const, input: null, activatedBy: null } }));
    for (const lane of open) fs.mkdirSync(path.join(lane.worktreeDir!, ".git"), { recursive: true });
    savePipelines([finished, ...open]);
    const [a, b] = open.map(lane => fs.realpathSync(lane.worktreeDir!)) as [string, string];
    const scratch = statePath("scratch"), directory = path.join(scratch, "llv-stage-000001"), payload = path.join(directory, "payload");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); fs.writeFileSync(payload, "fixture");
    store = new AttemptTempStore();
    store.register({ directory, pipelineId: finished.id, launchId: "fixture-launch", retainUntilClose: true, createdAt: WORK_TICK - 10 * 24 * HOUR });
    store.measure(directory, 8192, WORK_TICK);
    store.retainRoot(directory, Date.parse(finished.closedAt!) + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
    const quarantined = () => (list(scratch) as string[]).some(name => name.startsWith(".delegatus-trash-"));
    let made = 0, read = 0, linked = false;
    reads = spyOn(fs, "readdirSync").mockImplementation(((target: string, options: never) => {
      if (String(target).startsWith(path.join(b, "package-")) && ++read === turn) { linked = true; fs.symlinkSync(directory, path.join(a, "cache")); }
      return list(target, options);
    }) as never);
    const report = await runAttemptTempSweep({ availableBytes: () => 412e9,
      scan: () => { if (quarantined()) fs.mkdirSync(path.join(b, `package-${made++}`)); return { ownNamespace: null, processes: [] }; },
      references: (original, current, scan) => attemptReferencesClear(original, current, scan, async () => true),
    }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on", LLV_ATTEMPT_TEMP_CAP_BYTES: "1e12" });
    return { linked, removed: report!.removed, payload: fs.existsSync(payload), registered: store.has(directory) };
  } finally {
    reads?.mockRestore(); clock.mockRestore(); log.mockRestore(); store?.close(); closeAgentRegistryForTests();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test.skipIf(process.platform !== "linux")("a link made in one checkout while another is read keeps the root at every step of its removal", async () => {
  const kept: Awaited<ReturnType<typeof linkDuringRemoval>>[] = [];
  let last = await linkDuringRemoval(1);
  for (let turn = 2; last.linked && turn <= 20; turn++) { kept.push(last); last = await linkDuringRemoval(turn); }
  expect(kept).toEqual(kept.map(() => ({ linked: true, removed: 0, payload: true, registered: true })));
  // The last run made no link in time: every step was covered, the final
  // dispatch included, and the same root goes when nothing holds it.
  expect(kept.length).toBeGreaterThanOrEqual(3);
  expect(last).toEqual({ linked: false, removed: 1, payload: false, registered: false });
}, 120_000);
