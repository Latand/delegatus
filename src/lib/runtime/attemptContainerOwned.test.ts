import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { createCleanerJournal, diskCleanerStateFile, readCleanerJournal } from "@/lib/cleaner/diskJournal";
import { diskCleanerReport } from "@/lib/cleaner/diskReport";
import { runCleanerSweep } from "@/lib/cleaner/diskSweep";
import { statePath } from "@/lib/configDir";
import { pipelineIdentity, savePipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { writeJsonDurably } from "@/lib/state/durableJson";
import * as tempSweep from "@/lib/tempSweep";
import { attemptTempJournalPath, removeTreeViaTrash, type ProcessScan } from "@/lib/tempSweep";
import { attemptTempUtilityImage, NAMESPACE_DIRECTORY_LIMIT } from "./attemptCleanupContainer";
import { CLOSED, fakeEngine, FOREIGN, OWNED, scriptedEngine, stoppedClock, written, type Moment } from "./attemptContainerOwned.testSupport";
import { removeAttemptTree } from "./attemptTempFilesystem";
import { ATTEMPT_BINDING, attemptTempConfigParent } from "./attemptTempPaths";
import * as fence from "./attemptMutationFence";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { runAttemptTempSweep } from "./attemptTempProduction";
import * as removal from "./attemptTempRemoval";
import { AttemptTempStore } from "./attemptTempRetention";
import { finishedLane } from "./attemptTempRetention.testSupport";

const NOW = Date.parse("2035-01-15T00:00:00Z"), HOUR = 3600_000, PASS = "0123456789abcdef0123456789abcdef0123";
let saved: { state?: string; home?: string }, now: number, clock: ReturnType<typeof spyOn<DateConstructor, "now">>, cleanup: Array<() => void>;

beforeEach(() => {
  saved = { state: process.env.LLV_STATE_DIR, home: process.env.HOME }; now = NOW; cleanup = [];
  clock = spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
  clock.mockRestore(); closeAgentRegistryForTests();
  if (saved.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = saved.state;
  if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
});

type Pass = "expiry" | "cleaner" | "over-cap";
const PASSES: Pass[] = ["expiry", "cleaner", "over-cap"];
/** Ages every entry against the fixture's clock. A change time cannot be set, so
 * the clock has to stand well past the moment the fixture was made. */
function age(directory: string, at = NOW - 48 * HOUR) {
  execFileSync("/usr/bin/find", [directory, "-depth", "-exec", "touch", "-h", "-d", `@${at / 1000}`, "{}", "+"]);
  expect(fs.statSync(directory).ctimeMs).toBeLessThan(NOW - 24 * HOUR);
}
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "container-owned-")));
  process.env.LLV_STATE_DIR = path.join(root, "state"); process.env.HOME = path.join(root, "home");
  const repo = path.join(root, "repo"); fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const engine = fakeEngine(root);
  cleanup.push(engine.restore, () => fs.rmSync(root, { recursive: true, force: true }));
  const lanes: Pipeline[] = [];
  const processes: ProcessScan["processes"] = [], late = path.join(root, "processes.json");
  /** A stage root with container-owned data, released by its settled attempt
   * unless the options say otherwise. The over-cap pass takes a lane that closed
   * too recently for the expiry page. */
  const make = (name: string, kind: Pass = "expiry", options: { paused?: true; register?: false; released?: false; config?: true; owned?: string | null } = {}) => {
    const completedAt = new Date(NOW - (kind === "over-cap" ? 5 : 48) * HOUR).toISOString(), id = `lane-${name}`;
    const base = finishedLane(repo, kind === "over-cap" ? new Date(NOW - 150_000).toISOString() : completedAt);
    lanes.push({ ...base, ...pipelineIdentity(id, base.task, repo), id, repoDir: repo,
      ...(options.paused ? { state: "paused" as const, pausedState: "running" as const, closedAt: null } : {}),
      runs: [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: id, effectiveRole: base.stages[0]!.effectiveRole,
        conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: completedAt, completedAt,
        input: null, activatedBy: null, output: null, verdict: null, error: null }] }] });
    savePipelines(lanes);
    const leaf = name.padEnd(6, "0").slice(0, 6);
    const directory = options.config ? path.join(attemptTempConfigParent(), `llv-stage-config-${leaf}`) : statePath("scratch", `llv-stage-${leaf}`);
    const owned = path.join(directory, options.owned === undefined ? OWNED : options.owned ?? "own");
    fs.mkdirSync(path.join(owned, "base"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, "payload"), "readable");
    const data = path.join(owned, "base", "data"); fs.writeFileSync(data, Buffer.alloc(256 * 1024, 7));
    if (options.register !== false) {
      const store = new AttemptTempStore();
      try {
        store.register({ directory, pipelineId: id, launchId: id, retainUntilClose: false, createdAt: NOW - 72 * HOUR });
        if (options.released !== false && !options.paused) store.release(directory);
        if (kind === "over-cap") store.measure(directory, 300_000);
      } finally { store.close(); }
    }
    age(directory);
    return { directory, owned, data };
  };
  type Root = ReturnType<typeof make>;
  const intact = (root: Root) => {
    expect(fs.readFileSync(path.join(root.directory, "payload"), "utf8")).toBe("readable");
    expect(fs.statSync(root.data).size).toBe(256 * 1024);
  };
  const scan = () => ({ ownNamespace: null, processes: fs.existsSync(late) ? JSON.parse(fs.readFileSync(late, "utf8")) as typeof processes : processes });
  /** One real pass; each answer names every kept directory's reason. */
  const pass = async (kind: Pass) => {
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
    return { removed: result.removed ?? 0, reason: (directory: string) => {
      const row = result.kept.find(row => row.path === directory);
      return row && (row.code ? `${row.code}: ` : "") + row.reason;
    }, report: result };
  };
  const removals = () => engine.runs().filter(run => run.op === "remove");
  const ledger = (sql: string) => { const db = new Database(statePath("attempt-temp.sqlite")); try { db.exec(sql); } finally { db.close(); } };
  /** What a pass leaves that ends right after its quarantine rename: the real
   * writer, stopped at its first hold question. */
  const crashQuarantined = async (root: Root, idleRequiredMs?: number) => {
    void removeTreeViaTrash(root.directory, { journal: attemptTempJournalPath(root.directory), disposable: true, idleRequiredMs, held: () => new Promise<boolean>(() => {}) });
    expect(fs.existsSync(root.directory)).toBeFalse();
    const trash = JSON.parse(fs.readFileSync(attemptTempJournalPath(root.directory), "utf8")).trash as string;
    return path.join(trash, path.relative(root.directory, root.data));
  };
  return { root, repo, engine, processes, late, make, intact, pass, removals, ledger, crashQuarantined };
}
type Fixture = ReturnType<typeof fixture>; type Root = ReturnType<Fixture["make"]>;
const touch = (file: string) => fs.utimesSync(file, now / 1000 - 60, now / 1000 - 60);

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
    expect(args.filter(arg => ["-v", "--volume", "--privileged"].includes(arg) || arg.startsWith("--volume="))).toEqual([]);
    expect(path.dirname(run!.source)).toBe(path.dirname(directory));
    expect(path.basename(run!.source)).toStartWith(`.delegatus-trash-${path.basename(directory)}-`);
    // Writable without the mounts below it; the second view of the same directory is read-only.
    expect(args.filter((_, index) => args[index - 1] === "--mount")).toEqual([
      `type=bind,source=${run!.source},target=/attempt,bind-recursive=disabled`, `type=bind,source=${run!.source},target=/survey,readonly`]);
    for (const flag of ["--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges"]) expect(args).toContain(flag);
    // Reading needs the right to traverse; only the remover may change.
    const rights = (run: { args: string[] }) => run.args.filter(arg => arg.startsWith("--cap-add"));
    expect(rights(run!)).toEqual(["--cap-add=DAC_OVERRIDE", "--cap-add=FOWNER"]);
    const reads = f.engine.runs().filter(run => run.op !== "remove");
    expect([...new Set<string>(reads.map(run => run.op))].sort()).toEqual(["inspect", ...(kind === "expiry" ? [] : ["measure"]), "snapshot"]);
    for (const read of reads) { expect(rights(read)).toEqual(["--cap-add=DAC_READ_SEARCH"]); expect(read.args.filter(arg => arg.startsWith("type=bind"))).toEqual([`type=bind,source=${read.source},target=/attempt,readonly`]); }
  });

  const holds: Array<[string, RegExp, (f: Fixture, root: Root) => void]> = [
    ["whose lane is open", /ownership|live lane/, () => {}],
    ["referenced by a checkout link", /checkout link|scratch dependency/, (f, root) => {
      fs.symlinkSync(root.directory, path.join(f.repo, "dependency"), "dir");
      f.processes.push({ pid: 41, namespace: null, stamped: false, cwd: f.repo, paths: [f.repo] });
    }],
    ["mounted by a container", /container_mount_reference/, (f, root) => f.engine.configure({ mounts: [path.join(root.directory, OWNED)] })],
    ["used by a live process", /process/, (f, root) => f.processes.push({ pid: 41, namespace: null, stamped: false, cwd: root.directory, paths: [root.directory] })],
    ["written recently", /within three hours/, (_f, root) => touch(root.data)],
    ["whose attempt never recorded its release", /not_released: .*never recorded its release.*remove it by hand/, (f) => f.ledger("UPDATE roots SET released=0")],
    ["behind a symbolic link", /identity|ancestry|binding/, (f, root) => {
      const moved = path.join(f.root, "moved"); fs.renameSync(root.directory, moved); fs.symlinkSync(moved, root.directory, "dir");
      root.data = path.join(moved, OWNED, "base", "data");
    }],
    ["in an unknown state, because the engine cannot be asked", /start Docker[^]*permission denied/, f => f.engine.configure({ daemon: false })],
  ];
  describe.each(PASSES)("the %s pass keeps a directory", kind => {
    test.each(holds)("%s", async (name, reason, arrange) => {
      const paused = name === "whose lane is open", f = fixture(), root = f.make("a", kind, paused ? { paused } : {}); arrange(f, root);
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
    const f = fixture(), { directory } = f.make("a", "over-cap", { released: false }), listed = path.join(directory, "listed");
    fs.rmSync(path.join(directory, OWNED), { recursive: true }); age(directory);
    fs.mkdirSync(listed); fs.writeFileSync(path.join(listed, "data"), "keep"); touch(path.join(listed, "data")); fs.chmodSync(listed, 0o444);
    cleanup.unshift(() => { if (fs.existsSync(listed)) fs.chmodSync(listed, 0o700); });
    const result = await f.pass("over-cap");
    expect(result.removed).toBe(0);
    expect(result.reason(directory)).toBe("idle_tree_unreadable_tree: unreadable-tree");
  });

  const bun = (code: string) => `BUN_CONFIG_NO_CLEAR=1 ${process.execPath} -e '${code}'\n`;
  const changes: Array<[string, RegExp, Moment[], (f: Fixture, root: Root) => string]> = [
    ["a file rewritten in place", /recently_touched: container-owned data changed within three hours/, ["start", "proven"], () => `touch -d @${NOW / 1000 - 60} "$1/${OWNED}/base/data"`],
    ["a new directory", /protection_changed: .*changed after it was proven/, ["start", "proven"], () => `mkdir "$1/${OWNED}/late"`],
    ["a container that mounts it", /container_mount_reference/, ["start", "proven", "authorized"], (f, root) => {
      const live = path.join(f.root, "engine.json"), next = `${live}.mounted`;
      fs.writeFileSync(next, JSON.stringify({ ...JSON.parse(fs.readFileSync(live, "utf8")), mounts: [path.join(root.directory, OWNED)] }));
      return `cp '${next}' '${live}'`;
    }],
    ["a process that opened a file in it", /process_reference|authority changed/, ["start", "proven", "authorized"], f =>
      `printf '[{"pid":41,"namespace":null,"stamped":false,"cwd":"/","paths":["%s/payload"]}]' "$1" > '${f.late}'`],
    ["a checkout that links to it", /checkout link|scratch dependency/, ["start", "proven"], (f, root) =>
      `ln -s '${root.directory}' '${f.repo}/dependency'\nprintf '[{"pid":41,"namespace":null,"stamped":false,"cwd":"${f.repo}","paths":["${f.repo}"]}]' > '${f.late}'`],
    ["a ledger that takes the release back", /released|registration|authority|ownership/, ["start", "proven", "authorized"], () =>
      bun(`new (require("bun:sqlite").Database)("${statePath("attempt-temp.sqlite")}").exec("UPDATE roots SET released=0")`)],
  ];
  test.each(changes.flatMap(([name, reason, moments, arrange]) => moments.map(moment => [name, moment, reason, arrange] as const)))(
    "%s, when the removal container is at %s, keeps the directory", async (_name, moment, reason, arrange) => {
      const f = fixture(), root = f.make("a"); f.engine.at(moment, arrange(f, root));
      const result = await f.pass("expiry");
      expect(f.engine.hooks()).toMatchObject([{ moment, status: 0, stderr: "" }]);
      expect(f.removals()).toHaveLength(1);
      expect(result.removed).toBe(0);
      expect(result.reason(root.directory)).toMatch(reason);
      f.intact(root);
      expect(fs.existsSync(attemptTempJournalPath(root.directory))).toBeFalse();
    });

  describe("only this installation's own roots", () => {
    test("a copied ledger of another state directory removes nothing here", async () => {
      const f = fixture(), root = f.make("a"), first = statePath();
      const second = path.join(f.root, "second"); fs.cpSync(first, second, { recursive: true, filter: file => path.basename(file) !== "scratch" });
      closeAgentRegistryForTests(); process.env.LLV_STATE_DIR = second;
      const result = await f.pass("expiry");
      expect(result.reason(root.directory)).toMatch(/^root_binding_mismatch: /);
      f.intact(root); expect(f.engine.runs()).toEqual([]);
      // A root older than the binding is judged by where it lies.
      fs.rmSync(path.join(root.directory, ".delegatus-attempt-binding")); age(root.directory); now += 2 * HOUR;
      expect((await f.pass("expiry")).reason(root.directory)).toMatch(/^outside_installation: /); f.intact(root);
    });
    test("a redirected parent holds the root and its quarantine", async () => {
      const f = fixture(), root = f.make("a"), scratch = statePath("scratch"), moved = path.join(f.root, "moved");
      fs.renameSync(scratch, moved); fs.symlinkSync(moved, scratch, "dir");
      expect((await f.pass("expiry")).removed).toBe(0);
      f.intact(root);
    });
    test.each(PASSES)("the %s pass keeps a root another launch created", async kind => {
      const f = fixture(), root = f.make("a", kind); f.make("b", kind, { register: false });
      f.ledger("UPDATE roots SET launchId='lane-b',pipelineId='lane-b'");
      const result = await f.pass(kind);
      expect(result.reason(root.directory)).toMatch(/^root_binding_mismatch: another installation or launch/);
      f.intact(root); expect(f.removals()).toEqual([]);
    });
    test("container-owned data in the shared config parent needs the recorded creation", async () => {
      const f = fixture(), bound = f.make("a", "expiry", { config: true }), old = f.make("b", "expiry", { config: true });
      fs.rmSync(path.join(old.directory, ".delegatus-attempt-binding"));
      const result = await f.pass("expiry");
      expect(fs.existsSync(bound.directory)).toBeFalse();
      expect(result.reason(old.directory)).toMatch(/^root_binding_unproven: .*remove it by hand/);
      f.intact(old);
    });
  });

  describe("a quarantine another pass left behind", () => {
    test.each(PASSES)("the %s pass records the idle time its replay owes", async kind => {
      const f = fixture(), root = f.make("a", kind), copy = path.join(f.root, "journal.json");
      f.engine.at("start", `cp '${attemptTempJournalPath(root.directory)}' '${copy}'`);
      expect((await f.pass(kind)).removed).toBe(1);
      expect(f.engine.hooks()).toMatchObject([{ status: 0 }]);
      expect(JSON.parse(fs.readFileSync(copy, "utf8"))).toMatchObject({ directory: root.directory, idleRequiredMs: 3 * HOUR });
    });
    test.each([["with the recorded idle time", 3 * HOUR], ["of an older release, without one", undefined]] as const)(
      "%s keeps a file written since, and goes once it is idle", async (_name, idle) => {
        const f = fixture(), root = f.make("a"), data = await f.crashQuarantined(root, idle); touch(data);
        const result = await f.pass("expiry");
        expect(result.removed).toBe(0);
        expect(result.reason(root.directory)).toMatch(/recently_touched/);
        expect(fs.existsSync(root.data) || fs.existsSync(data)).toBeTrue();
        now += 4 * HOUR;
        expect((await f.pass("expiry")).removed).toBe(1);
        expect(fs.existsSync(root.directory) || fs.existsSync(data)).toBeFalse();
      });
    test("of a tree this user owns, left by the disk cleaner, keeps a file written since", async () => {
      const f = fixture(), root = f.make("a", "cleaner", { owned: null }), copy = path.join(f.root, "journal.json");
      // The real cleaner writes the journal; its remover never comes back.
      const stop = spyOn(removal, "removeTreeWithinAttemptBudget").mockImplementation(async () => { fs.copyFileSync(attemptTempJournalPath(root.directory), copy); throw new Error("fixture stop"); });
      try { await f.pass("cleaner"); } finally { stop.mockRestore(); }
      const idle = JSON.parse(fs.readFileSync(copy, "utf8")).idleRequiredMs; expect(idle).toBe(3 * HOUR);
      const data = await f.crashQuarantined(root, idle); touch(data); now += 40 * 60_000; touch(data);
      const result = await f.pass("expiry");
      expect(result.removed).toBe(0); expect(result.reason(root.directory)).toMatch(/recently_touched/);
    });
    test("whose release was taken back is not removed", async () => {
      const f = fixture(), root = f.make("a"), data = await f.crashQuarantined(root, 3 * HOUR); f.ledger("UPDATE roots SET released=0");
      const result = await f.pass("expiry");
      expect(result.removed).toBe(0); expect(result.reason(root.directory)).toMatch(/not_released/);
      expect(fs.existsSync(root.data) || fs.existsSync(data)).toBeTrue();
    });
  });

  describe("a directory of another user that this user can read and write", () => {
    test("goes through the engine as one proof, never half of it natively", async () => {
      const f = fixture(), root = f.make("a", "expiry", { owned: FOREIGN }); fs.chmodSync(root.owned, 0o1777);
      const native = spyOn(removal, "removeTreeWithinAttemptBudget");
      try { expect((await f.pass("expiry")).removed).toBe(1); expect(native).not.toHaveBeenCalled(); } finally { native.mockRestore(); }
      expect(f.removals()).toHaveLength(1); expect(fs.existsSync(root.directory)).toBeFalse();
    });
    test("keeps a file written recently", async () => {
      const f = fixture(), root = f.make("a", "expiry", { owned: FOREIGN }); fs.chmodSync(root.owned, 0o777); touch(root.data);
      const result = await f.pass("expiry");
      expect(result.reason(root.directory)).toMatch(/^recently_touched/); f.intact(root);
    });
    test("keeps every sibling when the engine cannot run", async () => {
      const f = fixture(), root = f.make("a", "expiry", { owned: FOREIGN }); fs.chmodSync(root.owned, 0o1777); f.engine.configure({ daemon: false });
      expect((await f.pass("expiry")).reason(root.directory)).toMatch(/^operator_permissions/); f.intact(root);
    });
  });

  test.each([["idle", 1], ["written meanwhile", 0]] as const)("a refused native removal hands over only with a fresh proof (%s)", async (state, removed) => {
    const f = fixture(), root = f.make("a", "expiry", { owned: null });
    const native = spyOn(removal, "removeTreeWithinAttemptBudget").mockImplementation(async directory => {
      if (!removed) touch(path.join(directory, "own", "base", "data"));
      throw Object.assign(new Error("EACCES: fixture refuses"), { code: "EACCES" });
    });
    try {
      const result = await f.pass("expiry");
      expect(result.removed).toBe(removed);
      expect(f.engine.runs().map(run => run.op)).toEqual(["snapshot", "remove"]);
      expect(f.removals()[0]!.args.join(" ")).toContain("test \"$digest\" = ");
      if (!removed) { expect(result.reason(root.directory)).toMatch(/recently_touched/); f.intact(root); }
    } finally { native.mockRestore(); }
    void state;
  });

  test("a mount that only the engine sees refuses in the removal container itself", async () => {
    const f = fixture(), root = f.make("a"); f.engine.configure({ submounts: [`${OWNED}/base`] });
    const result = await f.pass("expiry");
    expect(f.removals()).toHaveLength(1);
    expect(result.reason(root.directory)).toMatch(/^mount_boundary: a mount lies inside/); f.intact(root);
  });
  test("a container that ends between two questions is no reason to give up", async () => {
    const f = fixture(), root = f.make("a"); f.engine.configure({ vanishing: 1 });
    expect((await f.pass("expiry")).reason(root.directory)).toBeUndefined();
    expect(fs.existsSync(root.directory)).toBeFalse();
    const stuck = f.make("b"); f.engine.configure({ vanishing: 1_000 });
    const result = await f.pass("expiry");
    expect(result.reason(stuck.directory)).toMatch(/No such object/i); f.intact(stuck);
  });
  test.each([[1, 1], [1_000, 0]])("a mount table that changes during %i guards", async (changes, removed) => {
    const f = fixture(), root = f.make("a"), real = fence.attemptMutationCurrent; let left = changes;
    const guard = spyOn(fence, "attemptMutationCurrent").mockImplementation((...args) => {
      if (f.removals().length && left-- > 0) throw new AttemptTempBudgetDeferred("attempt mutation fence mount namespace changed");
      return real(...args);
    });
    try { expect((await f.pass("expiry")).removed).toBe(removed); } finally { guard.mockRestore(); }
    if (!removed) f.intact(root);
    // Every repeat asked the engine first, for containers still being started as well.
    const again = f.engine.listings().filter(args => args.includes("status=created"));
    expect(again).toHaveLength(removed ? 1 : 4);
  });
  // The fourth guard of a native removal is its last one.
  test.each([
    ["the container handoff", OWNED, 1, "mounts a parent", /^container_mount_reference: /],
    ["the last native guard", null, 4, "mounts a parent", /^container_mount_reference: /],
    ["the last native guard", null, 4, "stops answering", /^mutation_fence_changed|mount namespace changed/],
  ] as const)("a mount table that changes during %s (%#), when the engine then %s, keeps the directory", async (_name, owned, at, _event, reason) => {
    const f = fixture(), root = f.make("a", "expiry", { owned }), real = fence.attemptMutationCurrent; let calls = 0;
    const guard = spyOn(fence, "attemptMutationCurrent").mockImplementation((...args) => {
      if ((owned === null || f.removals().length) && ++calls === at) {
        f.engine.configure(_event === "mounts a parent" ? { ancestor: f.root } : { daemon: false });
        throw new AttemptTempBudgetDeferred("attempt mutation fence mount namespace changed");
      }
      return real(...args);
    });
    let result; try { result = await f.pass("expiry"); } finally { guard.mockRestore(); }
    expect(calls).toBe(at); expect(result.removed).toBe(0);
    expect(result.reason(root.directory)).toMatch(reason); f.intact(root);
  });
  test("an engine before version 25 gets the older name of the same bind option", async () => {
    const f = fixture(); f.make("a"); f.engine.configure({ oldEngine: true });
    expect((await f.pass("expiry")).removed).toBe(1);
    expect(f.removals()[0]!.args.find(arg => arg.includes("target=/attempt"))).toEndWith(",bind-nonrecursive=true");
  });

  /** BusyBox: a full batch of `-exec … {} +` that fails only makes the expression
   * false; the exit status is that of the last batch. */
  const busyboxFind = (f: Fixture) => f.engine.tool("find", `#!${process.execPath}
const { spawnSync } = require("node:child_process"), args = process.argv.slice(2), real = ${JSON.stringify(f.engine.real("find"))}, at = args.indexOf("-exec");
const inherit = { stdio: "inherit" };
if (at < 0) process.exit(spawnSync(real, args, inherit).status);
const files = spawnSync(real, [...args.slice(0, at), "-print0"], { encoding: "utf8" }).stdout.split("\\0").filter(Boolean).sort(), command = args.slice(at + 1, -2);
let status = 0;
for (let index = 0; index < files.length; index += 2) status = spawnSync(command[0], [...command.slice(1), ...files.slice(index, index + 2)], inherit).status;
process.exit(status);
`);
  test.each([
    ["every batch passes", 1, /^$/, () => {}],
    ["an early batch holds a keep marker", 0, /^keep_marker: .*delete the marker/, (_f: Fixture, root: Root) => fs.writeFileSync(path.join(root.owned, "a", ".delegatus-keep"), "")],
    ["an early batch cannot be read", 0, /^namespace_proof_failed: /, (f: Fixture) => f.engine.tool("stat", `#!/bin/sh\ncase "$*" in *${OWNED}/a*) echo "stat: fixture I/O error" >&2; exit 1;; esac\nexec ${f.engine.real("stat")} "$@"\n`)],
  ] as const)("a batch the engine's find does not report still counts: %s", async (_name, removed, reason, arrange) => {
    const f = fixture(), root = f.make("a");
    for (const name of ["a", "b", "c", "d"]) { fs.mkdirSync(path.join(root.owned, name, "real"), { recursive: true }); fs.writeFileSync(path.join(root.owned, name, ".git"), "gitdir: real\n"); }
    busyboxFind(f); arrange(f, root); age(root.directory);
    const result = await f.pass("expiry");
    expect(result.removed).toBe(removed);
    expect(result.reason(root.directory) ?? "").toMatch(reason);
    if (!removed) f.intact(root);
  });

  const repositories: Array<[string, boolean, (at: string) => void]> = [
    ["a .git directory", true, at => fs.mkdirSync(path.join(at, ".git"))],
    ["a .git file that points inside", true, at => { fs.mkdirSync(path.join(at, "real")); fs.writeFileSync(path.join(at, ".git"), "gitdir: real\n"); }],
    ["a bare repository", true, at => { fs.mkdirSync(path.join(at, "objects")); fs.mkdirSync(path.join(at, "refs")); }],
    ["linked objects beside a dangling HEAD", true, at => { fs.symlinkSync("/nowhere", path.join(at, "objects")); fs.symlinkSync("/nowhere", path.join(at, "HEAD")); }],
    ["objects alone", false, at => fs.mkdirSync(path.join(at, "objects"))],
    ["the empty marker of a uv cache", false, at => { fs.mkdirSync(path.join(at, "sdists-v9")); fs.writeFileSync(path.join(at, "sdists-v9", ".git"), ""); }],
  ];
  test.each(repositories)("the cleaner judges %s alike before and behind a closed directory", async (_name, holds, plant) => {
    const f = fixture(), seen = f.make("a", "cleaner", { owned: null }), closed = f.make("b", "cleaner");
    for (const root of [seen, closed]) { plant(path.join(root.owned, "base")); age(root.directory); }
    const result = await f.pass("cleaner");
    for (const root of [seen, closed]) {
      expect(fs.existsSync(root.directory)).toBe(holds);
      if (holds) expect(result.reason(root.directory)).toMatch(/git/i);
    }
  });

  test("a refused create names no container, so none is removed", async () => {
    const f = fixture(), root = f.make("a");
    f.engine.configure({ createError: { code: 1, stderr: "Error response from daemon: Conflict. The container name is already in use" } });
    expect((await f.pass("expiry")).reason(root.directory)).toMatch(/^operator_permissions[^]*already in use/);
    expect(f.engine.removed()).toEqual([]); f.intact(root);
  });
  test.each([
    ["the image is gone", { code: 125, stderr: "Error response from daemon: No such image: fixture-image" }],
    ["the entry point is missing", { code: 127, stderr: 'Error response from daemon: exec: "/bin/sh": stat /bin/sh: no such file or directory' }],
  ])("a removal container that never ran leaves the original in place: %s", async (_name, error) => {
    const f = fixture(), root = f.make("a"); f.engine.configure({ startError: { ...error, from: "remove" } });
    const result = await f.pass("expiry");
    expect(result.reason(root.directory)).toMatch(/^operator_permissions[^]*fixture-image|no such file/); f.intact(root);
    expect(fs.existsSync(attemptTempJournalPath(root.directory))).toBeFalse();
    const known = new Set(f.engine.runs().map(run => run.id));
    for (const id of f.engine.removed()) expect(known.has(id)).toBeTrue();
    f.engine.configure({ startError: null }); now += 2 * HOUR;
    expect((await f.pass("expiry")).removed).toBe(1);
  });

  test("a container that stalls where nobody can stop it ends by its own bound", async () => {
    const f = fixture(), root = f.make("a"), stall = path.join(f.root, "stall"), stalled = path.join(f.root, "stalled"), uptime = path.join(f.root, "uptime");
    const bound = path.join(f.root, "bound"), expire = path.join(f.root, "expire"), ended = path.join(f.root, "ended");
    fs.writeFileSync(uptime, fs.readFileSync("/proc/uptime"));
    f.engine.tool("sort", `#!/bin/sh\nif test -e '${stall}'; then echo > '${stalled}'; exec ${f.engine.real("sleep")} 600; fi\nexec ${f.engine.real("sort")} "$@"\n`);
    // The image's own \`timeout\`, on the test's word in place of the wall clock.
    f.engine.tool("timeout", `#!${process.execPath}
const fs = require("node:fs"), [, , , , seconds, ...command] = process.argv;
const child = require("node:child_process").spawn(command[0], command.slice(1), { stdio: "inherit", detached: true });
fs.writeFileSync(${JSON.stringify(bound)}, seconds);
child.on("exit", (code, signal) => { if (signal) fs.writeFileSync(${JSON.stringify(ended)}, signal); process.exit(signal ? 124 : code); });
const look = () => { if (fs.existsSync(${JSON.stringify(expire)})) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } };
fs.watch(${JSON.stringify(f.root)}, look); look();
`);
    f.engine.at("start", `touch '${stall}'`); f.engine.configure({ ignoreRm: true, uptime });
    const clock = stoppedClock(); cleanup.unshift(() => { clock.restore(); fs.writeFileSync(expire, ""); });
    const read = fs.readFileSync, boot = spyOn(fs, "readFileSync").mockImplementation(((file: string, ...rest: []) => read(file === "/proc/uptime" ? uptime : file, ...rest)) as typeof fs.readFileSync);
    cleanup.unshift(() => boot.mockRestore());
    const pass = f.pass("expiry");
    await written(stalled);
    const waited = clock.next(), result = await pass;
    expect(f.engine.hooks()).toMatchObject([{ status: 0 }]);
    expect(result.removed).toBe(0); expect(result.reason(root.directory)).toMatch(/^(namespace|root|tick)_budget: /); f.intact(root);
    // The client gave up; the container runs on and ends no later by its own bound.
    expect(fs.existsSync(ended)).toBeFalse();
    expect(waited).toBeGreaterThan(250); expect(Number(fs.readFileSync(bound, "utf8")) * 1000).toBeCloseTo(waited - 250, -1);
    fs.writeFileSync(expire, ""); await written(ended); f.intact(root);
  }, 60_000);
  test("a container that starts after its whole window never reaches the script", async () => {
    const f = fixture(), root = f.make("a"), uptime = path.join(f.root, "uptime"); fs.writeFileSync(uptime, fs.readFileSync("/proc/uptime"));
    f.engine.at("start", `echo '1000000000 0' > '${uptime}'`); f.engine.configure({ uptime });
    const result = await f.pass("expiry");
    expect(f.engine.hooks()).toMatchObject([{ moment: "start", status: 0 }]);
    expect(result.removed).toBe(0); expect(result.reason(root.directory)).toMatch(/^namespace_budget: /); f.intact(root);
  });

  test("another user's readable data in a root the ledger does not know stays whole", async () => {
    const f = fixture(), root = f.make("a", "expiry", { register: false, owned: FOREIGN }), own = f.make("b", "expiry", { register: false, owned: null });
    const { report } = await f.pass("expiry");
    expect(report.unregistered).toMatchObject({ found: 2, removed: 1, kept: { container_owned: 1 } });
    f.intact(root); expect(fs.existsSync(own.directory)).toBeFalse();
    expect(fs.readdirSync(statePath("scratch")).filter(name => name.startsWith("."))).toEqual([]);
  });

  test.each(PASSES)("a proof that keeps failing waits in the next %s pass and does not stop a neighbour", async kind => {
    const f = fixture(), broken = f.make("a", kind), sound = f.make("b", kind); fs.mkdirSync(path.join(broken.owned, "unreadable")); age(broken.directory);
    f.engine.tool("stat", `#!/bin/sh\ncase "$*" in *${OWNED}/unreadable*) echo "stat: fixture I/O error" >&2; exit 1;; esac\nexec ${f.engine.real("stat")} "$@"\n`);
    const first = await f.pass(kind);
    expect(first.reason(broken.directory)).toMatch(/^namespace_proof_failed: .*check the disk[^]*fixture I\/O error/);
    expect(fs.existsSync(sound.directory)).toBeFalse();
    const runs = f.engine.runs().length; now += 2 * 60_000;
    await f.pass(kind); expect(f.engine.runs()).toHaveLength(runs); f.intact(broken);
    f.engine.tool("stat", `#!/bin/sh\nexec ${f.engine.real("stat")} "$@"\n`); now += 24 * HOUR;
    expect((await f.pass("expiry")).removed).toBe(1);
  });

  // The fixture's image carries a smaller limit; the script states the real one.
  test.each([["at", 40, 1], ["over", 41, 0]] as const)("a closed tree %s the directory limit", async (_name, directories, removed) => {
    const f = fixture(), root = f.make("a"); f.engine.configure({ directoryLimit: 40 });
    // The root, the closed directory and its base count as well.
    for (let n = 3; n < directories; n++) fs.mkdirSync(path.join(root.owned, String(n)));
    age(root.directory);
    const result = await f.pass("expiry");
    expect(f.engine.runs()[0]!.args.join(" ")).toContain(`test "$total" -le ${NAMESPACE_DIRECTORY_LIMIT} `); expect(NAMESPACE_DIRECTORY_LIMIT).toBe(100_000);
    expect(result.removed).toBe(removed);
    if (removed) return;
    expect(result.reason(root.directory)).toMatch(/^namespace_directory_limit: more than 100000 directories/); f.intact(root);
    const runs = f.engine.runs().length; now += 2 * 60_000;
    await f.pass("expiry"); expect(f.engine.runs()).toHaveLength(runs);
  });

  test.each([
    ["a bare repository", (at: string) => { for (const name of ["objects", "refs"]) fs.mkdirSync(path.join(at, name), { recursive: true }); fs.writeFileSync(path.join(at, "HEAD"), "ref"); }],
    ["a .git file that points inside", (at: string) => { fs.mkdirSync(path.join(at, "real"), { recursive: true }); fs.writeFileSync(path.join(at, ".git"), "gitdir: real\n"); }],
    ["more entries than the disk cleaner walks", (at: string) => { fs.mkdirSync(at); for (let n = 0; n < 60; n++) fs.writeFileSync(path.join(at, String(n)), ""); }],
  ])("ordinary expiry removes container data beside %s", async (_name, plant) => {
    const f = fixture(), root = f.make("a"), inspect = tempSweep.inspectTree; plant(path.join(root.directory, "cache")); age(root.directory);
    const walk = spyOn(tempSweep, "inspectTree").mockImplementation((directory, options = {}) => inspect(directory, { ...options, limit: options.limit ?? 50 }));
    try {
      const result = await f.pass("expiry");
      expect(result.reason(root.directory)).toBeUndefined(); expect(result.removed).toBe(1);
      expect(walk).toHaveBeenCalled(); expect(fs.existsSync(root.directory)).toBeFalse();
    } finally { walk.mockRestore(); }
  });

  test.each(["this", "another"] as const)("a config root of %s account, cut short in its removal, goes once it is idle", async account => {
    const f = fixture(), root = f.make("a", "expiry", { config: true }); f.engine.configure({ cut: ["payload", OWNED] });
    // The recovery page reads the scratch directory first; both shapes reach the config root.
    if (account === "this") fs.mkdirSync(statePath("scratch"), { recursive: true });
    if (account === "another") { process.env.HOME = path.join(f.root, "other-home"); fs.mkdirSync(process.env.HOME); }
    fs.writeFileSync(path.join(root.directory, "gone"), ""); age(root.directory);
    expect((await f.pass("expiry")).removed).toBe(0);
    const { trash } = JSON.parse(fs.readFileSync(attemptTempJournalPath(root.directory), "utf8")) as { trash: string };
    expect(fs.existsSync(path.join(trash, "gone"))).toBeFalse();
    now += HOUR; touch(path.join(trash, "payload"));
    const refused = await f.pass("expiry");
    expect(refused.reason(root.directory)).toMatch(/recently_touched/);
    expect(fs.existsSync(attemptTempJournalPath(root.directory))).toBeFalse(); f.intact(root);
    f.engine.configure({ cut: null }); now += 4 * HOUR;
    const last = await f.pass("expiry");
    expect(last.reason(root.directory)).toBeUndefined(); expect(last.removed).toBe(1); expect(fs.existsSync(root.directory)).toBeFalse();
  });

  test("a directory this user closed is not called container-owned", async () => {
    const f = fixture(), closed = f.make("a", "expiry", { owned: CLOSED, released: false }), left = f.make("b", "expiry", { released: false });
    const result = await f.pass("expiry");
    expect(result.removed).toBe(0);
    expect(result.reason(closed.directory)).toMatch(/^unreadable_unreleased: this user cannot read or empty a directory inside.*chmod/); f.intact(closed);
    expect(result.reason(left.directory)).toMatch(/^not_released: container-owned data/); f.intact(left);
  });
  test.each(PASSES)("the %s pass says that a root is closed, not that another launch made it", async kind => {
    const f = fixture(), root = f.make("a", kind), readlink = fs.readlinkSync;
    const closed = spyOn(fs, "readlinkSync").mockImplementation(((file: string, ...rest: []) => {
      if (String(file) === path.join(root.directory, ATTEMPT_BINDING)) throw Object.assign(new Error("EACCES: permission denied, readlink"), { code: "EACCES" });
      return readlink(file, ...rest);
    }) as typeof fs.readlinkSync);
    try { expect((await f.pass(kind)).reason(root.directory)).toMatch(/^root_unreadable: the directory is closed to this user.*chmod u\+rwx/); } finally { closed.mockRestore(); }
    f.intact(root); expect(f.removals()).toEqual([]);
    now += 2 * HOUR; expect((await f.pass(kind)).removed).toBe(1);
  });

  describe("a file of another user directly in a directory of this one", () => {
    const plant = (f: Fixture, released: boolean) => {
      const root = f.make("a", "expiry", { owned: null, ...(released ? {} : { released: false }) }), file = path.join(root.directory, FOREIGN);
      fs.writeFileSync(file, "left behind"); age(root.directory); return { ...root, file };
    };
    test("stays without a recorded release", async () => {
      const f = fixture(), root = plant(f, false); touch(root.file);
      const result = await f.pass("expiry");
      expect(result.removed).toBe(0); expect(result.reason(root.directory)).toMatch(/^not_released: /); f.intact(root);
    });
    test("stays while it is fresh, and goes through the engine once idle", async () => {
      const f = fixture(), root = plant(f, true); touch(root.file);
      const result = await f.pass("expiry");
      expect(result.removed).toBe(0); expect(result.reason(root.directory)).toMatch(/^recently_touched: /); f.intact(root);
      now += 4 * HOUR; expect((await f.pass("expiry")).removed).toBe(1); expect(f.removals()).toHaveLength(1);
    });
  });

  test.each(["cleaner", "over-cap"] as const)("a measurement that only ran out of time in the %s pass is a spent budget", async kind => {
    const f = fixture(), root = f.make("a", kind); f.engine.tool("du", "#!/bin/sh\nexit 124\n");
    const result = await f.pass(kind);
    expect(f.engine.runs().map(run => run.op)).toContain("measure");
    expect(result.removed).toBe(0); expect(result.reason(root.directory)).toMatch(/^namespace_budget: /); f.intact(root);
    const store = new AttemptTempStore(); try { expect(store.blockedRoots().roots).toBe(0); } finally { store.close(); }
    f.engine.tool("du", `#!/bin/sh\nexec ${f.engine.real("du")} "$@"\n`); now += 2 * 60_000;
    expect((await f.pass(kind)).removed).toBe(1);
  });

  test("every kept root has its own reason on record, beyond what a summary shows", async () => {
    const f = fixture(), roots = ["a", "b", "c", "d", "e", "g"].map(name => f.make(name, "cleaner"));
    const [keep, git, recent, mounted, unreleased, busy] = roots as [Root, Root, Root, Root, Root, Root];
    fs.writeFileSync(path.join(keep.owned, ".delegatus-keep"), ""); fs.mkdirSync(path.join(git.owned, ".git"));
    for (const root of [keep, git]) age(root.directory);
    touch(recent.data); f.engine.configure({ mounts: [mounted.owned] }); f.ledger(`UPDATE roots SET released=0 WHERE directory='${unreleased.directory}'`);
    f.processes.push({ pid: 41, namespace: null, stamped: false, cwd: busy.directory, paths: [busy.directory] });
    expect((await f.pass("cleaner")).removed).toBe(0);
    const { holds } = JSON.parse(fs.readFileSync(statePath("attempt-temp-holds.json"), "utf8")) as { holds: Array<{ directory: string; code: string; reason: string }> };
    const row = (root: Root) => holds.find(hold => hold.directory === root.directory)!;
    expect([keep, git, recent, mounted, unreleased, busy].map(root => row(root).code)).toEqual(
      ["keep_marker", "git_boundary", "recently_touched", "container_mount_reference", "not_released", "process_reference"]);
    expect(row(keep).reason).toContain(`at ${OWNED}/.delegatus-keep`); expect(row(git).reason).toContain(`at ${OWNED}/.git`);
    // The blocked list of a report stops at 32 roots, and a hold with no counted directory is listed too.
    const store = new AttemptTempStore();
    try {
      for (let n = 0; n < 34; n++) {
        const directory = statePath("scratch", `llv-stage-x${String(n).padStart(5, "0")}`); fs.mkdirSync(directory);
        store.register({ directory, pipelineId: null, launchId: directory, retainUntilClose: false, createdAt: NOW });
        store.recordBlocked(directory, { count: 0, entries: [] }, NOW); store.recordHold(directory, "operator_permissions", `reason ${n}`, NOW);
      }
      expect(store.blockedRoots()).toMatchObject({ roots: 34 }); expect(store.blockedRoots().listed).toHaveLength(32);
      expect(store.holds()).toHaveLength(40); expect(store.holds().find(hold => hold.directory.endsWith("x00033"))!.reason).toBe("reason 33");
      store.forget(keep.directory); expect(store.holds()).toHaveLength(39);
    } finally { store.close(); }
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
      const { directory } = f.make("a", kind), image = await attemptTempUtilityImage();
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
    f.intact(root);
  });

  test("the status counts the bytes the volume gained", async () => {
    const f = fixture(); f.make("a");
    const stat = fs.statfsSync(f.root), removed = () => f.removals().some(run => !fs.existsSync(path.join(run.source, "payload")));
    const free = spyOn(fs, "statfsSync").mockImplementation((() => ({ ...stat, bsize: 4096, bfree: removed() ? 1_010 : 1_000, bavail: 1e9, blocks: 2e9 })) as unknown as typeof fs.statfsSync);
    try { expect((await f.pass("expiry")).report).toMatchObject({ removed: 1, reclaimedBytes: 10 * 4096 }); }
    finally { free.mockRestore(); }
  });

  /** Free space as the volume would report it, growing by ten blocks once `when` holds. */
  const volume = (f: Fixture, when: () => boolean, blocks = 10) => {
    const stat = fs.statfsSync(f.root);
    const free = spyOn(fs, "statfsSync").mockImplementation((() => ({ ...stat, bsize: 4096, bfree: when() ? 1_000 + blocks : 1_000, bavail: 1e9, blocks: 2e9 })) as unknown as typeof fs.statfsSync);
    cleanup.unshift(() => free.mockRestore());
  };
  test("space another writer frees during a refused removal is not this pass's", async () => {
    const f = fixture(), root = f.make("a"); f.engine.at("proven", `touch "$1/${OWNED}/.delegatus-keep"`);
    volume(f, () => f.removals().length > 0);
    const result = await f.pass("expiry");
    expect(f.engine.hooks()).toMatchObject([{ status: 0 }]);
    expect(result.reason(root.directory)).toMatch(/^keep_marker/); f.intact(root);
    expect(result.report).toMatchObject({ removed: 0, reclaimedBytes: 0 });
  });
  test.each(["expiry", "cleaner"] as const)("a file with a second name elsewhere goes, and the %s status shows that the volume gained nothing", async kind => {
    const f = fixture(), root = f.make("a", kind); fs.linkSync(root.data, path.join(f.root, "second-name")); volume(f, () => false);
    const { report, removed } = await f.pass(kind); expect(removed).toBe(1);
    if (kind === "expiry") {
      expect(report.reclaimedBytes).toBe(0); expect(report.removedBytes).toBeGreaterThan(256 * 1024);
      expect(report.outcomes.find((row: { directory: string }) => row.directory === root.directory)).toMatchObject({ disposition: "removed", freedBytes: 0 });
      return;
    }
    const journal = await readCleanerJournal(PASS);
    expect(journal.removed["attempt-temp"]).toBeGreaterThan(256 * 1024); expect(journal.freed["attempt-temp"]).toBe(0);
    const text = (freed: typeof journal.freed) => diskCleanerReport({ id: PASS, project: "fixture", mode: "on", episode: null, startedAt: now, before: [],
      finished: { at: now, after: [], removed: journal.removed, freed, uncertain: 0, kept: [], errors: 0, incomplete: false } });
    expect(text(journal.freed)).toMatch(/\(на диску звільнено 0/);
    expect(text({ ...journal.freed, "attempt-temp": null })).toContain("(на диску звільнено невідомо)");
  });
  test("space another writer frees during a removal is not counted as the root's", async () => {
    const f = fixture(), root = f.make("a", "cleaner"); volume(f, () => !fs.readdirSync(path.dirname(root.directory)).some(name => name.includes(path.basename(root.directory))), 12_000_000);
    expect((await f.pass("cleaner")).removed).toBe(1);
    const journal = await readCleanerJournal(PASS);
    expect(journal.freed["attempt-temp"]).toBe(journal.removed["attempt-temp"]); expect(journal.freed["attempt-temp"]).toBeLessThan(1024 * 1024);
    // The expiry page trusts an earlier record, which cannot tell whose space it was.
    const recorded = f.make("b"); f.ledger(`UPDATE roots SET bytes=300000,measuredAt=${NOW} WHERE directory='${recorded.directory}'`);
    volume(f, () => !fs.readdirSync(path.dirname(recorded.directory)).some(name => name.includes(path.basename(recorded.directory))), 12_000_000);
    const { report, removed } = await f.pass("expiry"); expect(removed).toBe(1);
    expect(report.outcomes.find((row: { directory: string }) => row.directory === recorded.directory)).toMatchObject({ disposition: "removed", freedBytes: null });
  });
  test("a removal whose free space could not be read is unknown, not zero", async () => {
    const f = fixture(); f.make("a", "cleaner");
    const free = spyOn(fs, "statfsSync").mockImplementation(() => { throw new Error("fixture"); }); cleanup.unshift(() => free.mockRestore());
    expect((await f.pass("cleaner")).removed).toBe(1);
    expect((await readCleanerJournal(PASS)).freed["attempt-temp"]).toBeNull();
  });
});

describe.skipIf(process.platform !== "linux")("the last step of a removal", () => {
  const tree = () => {
    const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "removal-target-"))), holder = path.join(parent, "holder"), directory = path.join(holder, "tree");
    cleanup.push(() => fs.rmSync(parent, { recursive: true, force: true }));
    fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, "payload"), "claimed");
    return { parent, holder, directory };
  };
  /** Puts another directory under the same path, through its name or its parent. */
  const rebind = (kind: "name" | "ancestor", target: string, content: string | null) => {
    const moved = kind === "name" ? target : path.dirname(target);
    fs.renameSync(moved, moved + "-moved"); fs.mkdirSync(target, { recursive: true });
    if (content) fs.writeFileSync(path.join(target, "payload"), content);
    return path.join(kind === "name" ? target + "-moved" : path.join(path.dirname(target) + "-moved", path.basename(target)));
  };
  test.each(["name", "ancestor"] as const)("the native remover keeps both trees when the %s changes before it starts", async kind => {
    const f = tree(); let target = "", moved = "";
    const { promisify } = await import("node:util"), { execFile } = await import("node:child_process"), exec = promisify(execFile);
    await expect(removal.removeTreeWithinAttemptBudget(f.directory, () => {}, (async (...args: Parameters<typeof exec>) => {
      target = (args[1] as string[])[2]!; moved = rebind(kind, target, "replacement");
      return exec(...args);
    }) as unknown as Parameters<typeof removal.removeTreeWithinAttemptBudget>[2])).rejects.toThrow("replacement retained");
    expect(fs.readFileSync(path.join(target, "payload"), "utf8")).toBe("replacement");
    expect(fs.readFileSync(path.join(moved, "payload"), "utf8")).toBe("claimed");
  });
  test("the native remover takes the creation binding last", async () => {
    const f = tree(), binding = path.join(f.directory, ATTEMPT_BINDING); fs.symlinkSync("digest", binding); let target = "";
    const { promisify } = await import("node:util"), { execFile } = await import("node:child_process"), exec = promisify(execFile);
    const refuse = `const real = require("node:fs"), rm = real.rmSync; real.rmSync = (file, ...rest) => { if (file.endsWith("/payload")) throw Object.assign(new Error("fixture"), { code: "EACCES" }); return rm(file, ...rest); };`;
    const run = (prelude: string) => (async (file: string, args: string[], options: object) => { target = args[2]!; return exec(file, [args[0]!, prelude + args[1]!, ...args.slice(2)], options); }) as unknown as Parameters<typeof removal.removeTreeWithinAttemptBudget>[2];
    await expect(removal.removeTreeWithinAttemptBudget(f.directory, () => {}, run(refuse))).rejects.toThrow("EACCES");
    expect(fs.readdirSync(target).sort()).toEqual([ATTEMPT_BINDING, "payload"]);
    fs.renameSync(target, f.directory); await removal.removeTreeWithinAttemptBudget(f.directory, () => {}, run(""));
    expect(fs.readdirSync(f.holder)).toEqual([]);
  });
  test("a root its owner closed to writing still loses the binding the container left", async () => {
    const f = tree(), bin = path.join(f.parent, "bin"); fs.mkdirSync(bin); fs.symlinkSync("digest", path.join(f.directory, ATTEMPT_BINDING)); fs.chmodSync(f.directory, 0o500);
    scriptedEngine(path.join(bin, "docker"), { remove: `fs.chmodSync(source, 0o700); fs.rmSync(source + "/payload"); fs.chmodSync(source, 0o500)` });
    const PATH = process.env.PATH; process.env.PATH = bin + path.delimiter + PATH; cleanup.unshift(() => { process.env.PATH = PATH; });
    await removeAttemptTree(f.directory, f.directory, async () => true, true, () => true, () => true);
    expect(fs.existsSync(f.directory)).toBeFalse();
  });
  test.each(["name", "ancestor"] as const)("an emptied root whose %s changes in the last guard leaves the replacement", async kind => {
    const f = tree(), bin = path.join(f.parent, "bin"); fs.mkdirSync(bin);
    scriptedEngine(path.join(bin, "docker"), { remove: 'for (const name of fs.readdirSync(source)) fs.rmSync(source + "/" + name, { recursive: true })' });
    const PATH = process.env.PATH; process.env.PATH = bin + path.delimiter + PATH; cleanup.unshift(() => { process.env.PATH = PATH; });
    let moved = "";
    await expect(removeAttemptTree(f.directory, f.directory, async () => true, true, () => true, () => { moved = rebind(kind, f.directory, null); return true; })).rejects.toThrow("identity changed before namespace rmdir");
    expect(fs.readdirSync(f.directory)).toEqual([]); expect(fs.readdirSync(moved)).toEqual([]);
  });
});
