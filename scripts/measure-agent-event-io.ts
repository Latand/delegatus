/**
 * Disk syncs and main-thread time of the work the Viewer does for its agents:
 *
 *   bun scripts/measure-agent-event-io.ts events     # agent events, reported per 1000
 *   bun scripts/measure-agent-event-io.ts projects   # 100 project lookups
 *
 * Synthetic and self-contained: every file lives under a fresh directory in
 * TMPDIR, which is removed at the end. Syncs are counted by `strace` around a
 * separate run, so tracing never inflates the reported time. The script uses only
 * exports older revisions have too, so the same file measures a base checkout.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mode = process.argv[2] ?? "events";
/** Enough for stable per-event figures; a base revision syncs several times for each. */
const EVENTS = 300;
const root = process.env.MEASURE_ROOT ?? fs.mkdtempSync(path.join(os.tmpdir(), "agent-event-io-"));
const at = (ms: number) => new Date(1_760_000_000_000 + ms).toISOString();

/** Eight sessions take turns, each in one long turn: tools, deltas, limits and statuses. */
async function events() {
  const { FileRuntimeEventStore } = await import("../src/lib/runtime/eventStore");
  const store = new FileRuntimeEventStore(path.join(root, "structured-host-events"));
  const SESSIONS = 8;
  const seq = new Array<number>(SESSIONS).fill(0);
  for (let session = 0; session < SESSIONS; session++) {
    store.append(`session-${session}`, { kind: "turn-started", turnId: "turn", seq: ++seq[session]!, accountingAt: at(0) });
  }
  const text = "x".repeat(400);
  const samples: number[] = [];
  for (let index = 0; index < EVENTS; index++) {
    const session = index % SESSIONS;
    const step = Math.floor(index / SESSIONS);
    const next = ++seq[session]!;
    const id = `tool-${Math.floor(step / 4)}`;
    const event = step % 4 === 0 ? { kind: "item" as const, turnId: "turn", phase: "started" as const, item: { type: "commandExecution", id, command: text }, accountingAt: at(index), seq: next }
      : step % 4 === 1 ? { kind: "item" as const, turnId: "turn", phase: "completed" as const, item: { type: "commandExecution", id, output: text }, accountingAt: at(index), seq: next }
        : step % 4 === 2 ? { kind: "delta" as const, turnId: "turn", text, seq: next }
          : { kind: "limits" as const, snapshot: { usedPercent: index % 100 }, seq: next };
    const started = performance.now();
    store.append(`session-${session}`, event);
    samples.push(performance.now() - started);
    if (index % 50 === 49) await new Promise(resolve => setImmediate(resolve));
  }
  return samples;
}

/** One request resolves the project of a hundred conversations in twenty worktrees. */
async function projects() {
  const git = (cwd: string, ...args: string[]) => {
    const run = spawnSync("git", ["-c", "user.name=probe", "-c", "user.email=probe@example.invalid", ...args], { cwd, encoding: "utf8" });
    if (run.status !== 0) throw new Error(run.stderr);
  };
  const repo = path.join(root, "repo");
  if (!fs.existsSync(repo)) {
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "remote", "add", "origin", "https://example.invalid/probe/repo.git");
    git(repo, "commit", "-q", "--allow-empty", "-m", "probe");
    for (let index = 0; index < 20; index++) git(repo, "worktree", "add", "-q", "-b", `lane-${index}`, path.join(root, `lane-${index}`));
  }
  const { projectInfoFromCwd } = await import("../src/lib/scanner/describe");
  const { canonicalProject, persistProjectAliases } = await import("../src/lib/projects/aliases");
  const { saveFlows } = await import("../src/lib/flows/store");
  const { saveWorkflows } = await import("../src/lib/workflows/store");
  // A used installation holds these collections in its database.
  saveFlows([]); saveWorkflows([]);
  persistProjectAliases([{ source: `dir-${"0".repeat(32)}`, target: `repo-${"1".repeat(32)}`, displayName: "probe" }]);
  // Lanes, and folders inside the main checkout: both shapes sessions run in.
  const cwds = Array.from({ length: 20 }, (_, index) => index % 2 ? path.join(root, `lane-${index}`) : path.join(repo, "src", `part-${index}`));
  for (const cwd of cwds) { fs.mkdirSync(cwd, { recursive: true }); projectInfoFromCwd(cwd); }
  await new Promise(resolve => setTimeout(resolve, 2_000));
  // Count the synchronous file calls of the lookups themselves; a trace of the
  // whole process would be dominated by building the repository.
  const calls: Record<string, number> = {};
  for (const name of ["statSync", "lstatSync", "readFileSync", "openSync", "existsSync"] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => { calls[name] = (calls[name] ?? 0) + 1; return original(...args); };
  }
  const samples: number[] = [];
  for (let index = 0; index < 100; index++) {
    const started = performance.now();
    const info = projectInfoFromCwd(cwds[index % cwds.length]!);
    if (info) canonicalProject(info.project);
    samples.push(performance.now() - started);
  }
  fileCalls = calls;
  return samples;
}

let fileCalls: Record<string, number> | undefined;
process.env.LLV_STATE_DIR = path.join(root, "state");
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
if (process.env.MEASURE_ROOT) {
  const begin = performance.now();
  const samples = mode === "projects" ? await projects() : await events();
  const total = samples.reduce((sum, value) => sum + value, 0);
  samples.sort((left, right) => left - right);
  const per = mode === "projects" ? 100 : 1_000;
  console.log(JSON.stringify({ mode, per, mainThreadMs: +(total * per / samples.length).toFixed(1),
    p50Ms: +samples[Math.floor(samples.length / 2)]!.toFixed(3), p99Ms: +samples[Math.floor(samples.length * 0.99)]!.toFixed(3),
    wallMs: +(performance.now() - begin).toFixed(0), ...(fileCalls ? { fileCalls } : {}) }));
} else {
  const run = (prefix: string[]) => {
    const own = fs.mkdtempSync(path.join(root, "run-"));
    const child = spawnSync(prefix[0] ?? process.execPath, [...prefix.slice(1), ...(prefix.length ? [process.execPath] : []), import.meta.path, mode],
      { encoding: "utf8", env: { ...process.env, MEASURE_ROOT: own } });
    if (child.status !== 0) throw new Error(child.stderr || `measurement exited ${child.status}`);
    return child.stdout.trim();
  };
  try {
    for (let round = 0; round < 3; round++) console.log(run([]));
    if (mode === "events") {
      const trace = path.join(root, "trace");
      run(["strace", "-f", "-qq", "-e", "trace=fsync,fdatasync", "-o", trace]);
      const syncs = fs.readFileSync(trace, "utf8").split("\n").filter(line => /f(data)?sync\(/.test(line)).length;
      console.log(JSON.stringify({ mode, per: 1_000, syncs: Math.round(syncs * 1_000 / EVENTS) }));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
