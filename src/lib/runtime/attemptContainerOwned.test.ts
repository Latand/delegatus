import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { createCleanerJournal, diskCleanerStateFile } from "@/lib/cleaner/diskJournal";
import { runCleanerSweep } from "@/lib/cleaner/diskSweep";
import { statePath } from "@/lib/configDir";
import { pipelineIdentity, savePipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { attemptTempJournalPath, type ProcessScan } from "@/lib/tempSweep";
import { fakeEngine, OWNED } from "./attemptContainerOwned.testSupport";
import { attemptTempUtilityImage } from "./attemptTempFilesystem";
import { runAttemptTempSweep } from "./attemptTempProduction";
import { AttemptTempStore } from "./attemptTempRetention";
import { finishedLane } from "./attemptTempRetention.testSupport";

const NOW = Date.parse("2035-01-15T00:00:00Z"), HOUR = 3600_000, PASS = "0123456789abcdef0123456789abcdef0123";
let saved: string | undefined, now: number, clock: ReturnType<typeof spyOn<DateConstructor, "now">>, cleanup: Array<() => void>;

beforeEach(() => {
  saved = process.env.LLV_STATE_DIR; now = NOW; cleanup = [];
  clock = spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
  clock.mockRestore(); closeAgentRegistryForTests();
  if (saved === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = saved;
});

type Pass = "expiry" | "cleaner" | "over-cap";
const PASSES: Pass[] = ["expiry", "cleaner", "over-cap"];
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "container-owned-")));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const repo = path.join(root, "repo"); fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const engine = fakeEngine(root);
  cleanup.push(engine.restore, () => fs.rmSync(root, { recursive: true, force: true }));
  const lanes: Pipeline[] = [];
  const processes: ProcessScan["processes"] = [];
  /** A stage root with container-owned data, settled unless the lane is paused. The
   * over-cap pass takes a lane that closed too recently for the expiry page. */
  const make = (name: string, kind: Pass = "expiry", options: { paused?: true; register?: false } = {}) => {
    const completedAt = new Date(NOW - (kind === "over-cap" ? 5 : 48) * HOUR).toISOString(), id = `lane-${name}`;
    const base = finishedLane(repo, kind === "over-cap" ? new Date(NOW - 150_000).toISOString() : completedAt);
    lanes.push({ ...base, ...pipelineIdentity(id, base.task, repo), id, repoDir: repo,
      ...(options.paused ? { state: "paused" as const, pausedState: "running" as const, closedAt: null } : {}),
      runs: [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: id, effectiveRole: base.stages[0]!.effectiveRole,
        conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: completedAt, completedAt,
        input: null, activatedBy: null, output: null, verdict: null, error: null }] }] });
    savePipelines(lanes);
    const directory = statePath("scratch", `llv-stage-${name.padEnd(6, "0").slice(0, 6)}`);
    fs.mkdirSync(path.join(directory, OWNED, "base"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, "payload"), "readable");
    const data = path.join(directory, OWNED, "base", "data"); fs.writeFileSync(data, Buffer.alloc(256 * 1024, 7));
    if (options.register !== false) {
      const store = new AttemptTempStore();
      try { store.register({ directory, pipelineId: id, launchId: id, retainUntilClose: false, createdAt: NOW - 72 * HOUR });
        if (kind === "over-cap") store.measure(directory, 300_000); }
      finally { store.close(); }
    }
    return { directory, data };
  };
  /** One real pass; each answer names every kept directory's reason. */
  const pass = async (kind: Pass) => {
    const scan = () => ({ ownNamespace: null, processes });
    if (kind !== "cleaner") {
      await runAttemptTempSweep({ scan, availableBytes: () => 531e9 }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on",
        ...(kind === "over-cap" ? { LLV_ATTEMPT_TEMP_CAP_BYTES: "1" } : {}) });
      const report = JSON.parse(fs.readFileSync(statePath("attempt-temp-report.json"), "utf8"));
      return { removed: report.removed as number, reason: (directory: string) => {
        const row = report.outcomes.find((row: { directory: string }) => row.directory === directory);
        return row && row.disposition !== "removed" ? `${row.reasonCode}: ${row.reason}` : undefined;
      }, report };
    }
    fs.rmSync(statePath("disk-cleaner"), { recursive: true, force: true });
    createCleanerJournal(PASS);
    writeJsonDurably(diskCleanerStateFile(), { id: PASS, startedAt: now, project: "fixture", mode: "on", episode: null, before: [] });
    const result = await runCleanerSweep({ id: PASS, class: "attempt-temp", after: "" }, { scan, now: () => now });
    return { removed: result.removed ?? 0, reason: (directory: string) => result.kept.find(row => row.path === directory)?.reason, report: result };
  };
  const removals = () => engine.runs().filter(run => run.op === "remove");
  return { root, repo, engine, processes, make, pass, removals };
}

describe.skipIf(process.platform !== "linux")("container-owned data in a released attempt directory", () => {
  test.each(PASSES)("the %s pass removes it through the engine, with only that directory mounted", async kind => {
    const f = fixture(), { directory } = f.make("a", kind), other = f.make("b", kind, { paused: true });
    const result = await f.pass(kind);
    expect(result.reason(directory)).toBeUndefined();
    expect(result.removed).toBe(1);
    if (kind === "over-cap") expect(result.report).toMatchObject({ expiryPage: { removed: 0 }, overCap: { removed: 1 } });
    expect(fs.existsSync(directory)).toBeFalse();
    expect(fs.existsSync(attemptTempJournalPath(directory))).toBeFalse();
    expect(fs.existsSync(other.data)).toBeTrue();
    const [run, ...rest] = f.removals(); expect(rest).toEqual([]);
    const args = run!.args;
    expect(args.filter(arg => ["--mount", "-v", "--volume", "--privileged"].includes(arg) || arg.startsWith("--volume="))).toEqual(["--mount"]);
    expect(path.dirname(run!.source)).toBe(path.dirname(directory));
    expect(path.basename(run!.source)).toStartWith(`.delegatus-trash-${path.basename(directory)}-`);
    expect(args[args.indexOf("--mount") + 1]).toBe(`type=bind,source=${run!.source},target=/attempt`);
    for (const flag of ["--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges"]) expect(args).toContain(flag);
    // The bound is inside the container too, where a killed client cannot leave it running.
    expect(args.some(arg => arg.includes("exec timeout -k"))).toBeTrue();
  });

  type Fixture = ReturnType<typeof fixture>; type Root = ReturnType<Fixture["make"]>;
  const touch = (file: string) => fs.utimesSync(file, NOW / 1000 - 60, NOW / 1000 - 60);
  const holds: Array<[string, RegExp, (f: Fixture, root: Root) => void]> = [
    ["not released", /ownership|live lane/, () => {}],
    ["referenced by a checkout link", /checkout link|scratch dependency/, (f, root) => {
      fs.symlinkSync(root.directory, path.join(f.repo, "dependency"), "dir");
      f.processes.push({ pid: 41, namespace: null, stamped: false, cwd: f.repo, paths: [f.repo] });
    }],
    ["mounted by a container", /container_mount_reference/, (f, root) => f.engine.configure({ mounts: [path.join(root.directory, OWNED)] })],
    ["used by a live process", /process/, (f, root) => f.processes.push({ pid: 41, namespace: null, stamped: false, cwd: root.directory, paths: [root.directory] })],
    ["written recently", /within three hours/, (_f, root) => touch(root.data)],
    ["behind a symbolic link", /identity|ancestry|binding/, (f, root) => {
      const moved = path.join(f.root, "moved"); fs.renameSync(root.directory, moved); fs.symlinkSync(moved, root.directory, "dir");
      root.data = path.join(moved, OWNED, "base", "data");
    }],
    ["in an unknown state, because the engine cannot be asked", /start Docker.*permission denied/, f => f.engine.configure({ daemon: false })],
  ];
  describe.each(PASSES)("the %s pass keeps a directory", kind => {
    test.each(holds)("%s", async (name, reason, arrange) => {
      const paused = name === "not released", f = fixture(), root = f.make("a", kind, paused ? { paused } : {}); arrange(f, root);
      const result = await f.pass(kind);
      expect(result.removed).toBe(0);
      expect(f.removals()).toEqual([]);
      expect(fs.statSync(root.data).size).toBe(256 * 1024);
      // The expiry page never selects a lane that has not ended.
      if (kind !== "expiry" || !paused) expect(result.reason(root.directory)).toMatch(reason);
    });
    test("absent from the ledger", async () => {
      const f = fixture(), root = f.make("a", kind, { register: false });
      expect((await f.pass(kind)).removed).toBe(0);
      expect(f.engine.runs()).toEqual([]);
      expect(fs.existsSync(root.data)).toBeTrue();
    });
  });

  test.skipIf(process.getuid?.() === 0)("a directory whose entries this user can list but not date keeps the tree", async () => {
    const f = fixture(), { directory } = f.make("a", "over-cap"), listed = path.join(directory, "listed");
    fs.rmSync(path.join(directory, OWNED), { recursive: true });
    fs.mkdirSync(listed); fs.writeFileSync(path.join(listed, "data"), "keep"); touch(path.join(listed, "data")); fs.chmodSync(listed, 0o444);
    cleanup.unshift(() => { if (fs.existsSync(listed)) fs.chmodSync(listed, 0o700); });
    const result = await f.pass("over-cap");
    expect(result.removed).toBe(0);
    expect(result.reason(directory)).toBe("idle_tree_unreadable_tree: unreadable-tree");
  });

  test.each([
    ["a file rewritten in place", `touch -d @${NOW / 1000 - 60} "$1/${OWNED}/base/data"`, "recently_touched"],
    ["a new directory", `mkdir "$1/${OWNED}/late"`, ""],
  ])("%s after the checks stops the removal container itself", async (_name, script, code) => {
    const f = fixture(), root = f.make("a"); f.engine.before(script);
    const result = await f.pass("expiry");
    expect(f.removals()).toHaveLength(1);
    expect(result.removed).toBe(0);
    expect(result.reason(root.directory)).toContain(code);
    expect(fs.statSync(root.data).size).toBe(256 * 1024);
    expect(fs.existsSync(attemptTempJournalPath(root.directory))).toBeFalse();
  });

  test.each(PASSES)("one failed removal neither stops the next directory nor repeats in the next %s pass", async kind => {
    const f = fixture(), broken = f.make("a", kind), sound = f.make("b", kind);
    f.engine.configure({ fail: [path.basename(broken.directory)] });
    const first = await f.pass(kind);
    expect(first.reason(broken.directory)).toContain("fixture I/O error");
    expect(fs.existsSync(sound.directory)).toBeFalse();
    const attempts = f.engine.runs().length;
    now += 2 * 60_000;
    const second = await f.pass(kind);
    expect(f.engine.runs()).toHaveLength(attempts);
    if (kind === "cleaner") expect(second.reason(broken.directory)).toMatch(/^waiting to retry: [^]*fixture I\/O error/);
    f.engine.configure({ fail: [] }); now += 24 * HOUR;
    // The expiry page owns a removal that already began.
    expect((await f.pass("expiry")).removed).toBe(1);
    expect(fs.existsSync(broken.directory)).toBeFalse();
  });

  test.skipIf(process.env.LLV_ATTEMPT_TEMP_DOCKER_TEST !== "1" || process.getuid?.() === 0)
    .each([["expiry", "700"], ["cleaner", "700"], ["expiry", "755"], ["cleaner", "755"]] as const)(
    "the %s pass removes another user's mode %s directory with the installed engine", async (kind, mode) => {
      const f = fixture(); f.engine.restore();
      const { directory } = f.make("a"), image = await attemptTempUtilityImage();
      const docker = (script: string) => execFileSync("docker", ["run", "--rm", "--pull=never", "--network=none", "--user=0", "--mount",
        `type=bind,source=${directory},target=/attempt`, "--entrypoint", "/bin/sh", image, "-c", script], { timeout: 15_000 });
      cleanup.unshift(() => { if (fs.existsSync(directory)) docker("find /attempt -mindepth 1 -delete"); });
      docker(`chown -R 999:999 /attempt/${OWNED}; chmod -R u=rwX,go=${mode === "700" ? "" : "rX"} /attempt/${OWNED}`);
      expect(() => fs.rmSync(path.join(directory, OWNED, "base", "data"))).toThrow();
      const result = await f.pass(kind);
      expect(result.reason(directory)).toBeUndefined();
      expect(result.removed).toBe(1);
      expect(fs.existsSync(directory)).toBeFalse();
    }, 30_000);

  test("without an installed image the directory stays whole and the status says what to do", async () => {
    const f = fixture(), root = f.make("a"); f.engine.configure({ images: [] });
    const { report } = await f.pass("expiry") as { report: { reclaimedBytes: number; blocked: { listed: Array<{ directory: string; reason: string }> } } };
    expect(fs.readFileSync(path.join(root.directory, "payload"), "utf8")).toBe("readable");
    expect(report.reclaimedBytes).toBe(0);
    expect(report.blocked.listed).toMatchObject([{ directory: root.directory }]);
    expect(report.blocked.listed[0]!.reason).toContain("docker pull busybox");
  });

  test("the status counts the bytes the volume gained", async () => {
    const f = fixture(); f.make("a");
    const stat = fs.statfsSync(f.root), removed = () => f.removals().length > 0;
    const free = spyOn(fs, "statfsSync").mockImplementation((() => ({ ...stat, bsize: 4096, bfree: removed() ? 1_010 : 1_000, bavail: 1e9, blocks: 2e9 })) as unknown as typeof fs.statfsSync);
    try { expect((await f.pass("expiry")).report).toMatchObject({ removed: 1, reclaimedBytes: 10 * 4096 }); }
    finally { free.mockRestore(); }
  });
});
