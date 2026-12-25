#!/usr/bin/env bun
/* The weekly memory report: docs/design/memory-source-switch.md §6 (slice 6)
   and the weekly metrics of docs/design/memory-quality-benchmark.md §4.2.

   bun scripts/memory-weekly-metrics.ts --state-dir <dir> [--project <key>] [--baseline FROM/TO] [--window FROM/TO]...
     [--deployments <deployments.json>]... [--held-change <ISO time>]... [--now <ISO time>]

   It copies the state database and the delivery ledger with VACUUM INTO into
   a private temporary directory, reads only the copies, and removes the
   directory it created. The project trial uses the seven days before the press
   and the seven days starting at drainedAt. A week whose reviews may still complete
   (until 24 hours after it ends, by --now) is reported as provisional and
   decides nothing; neither does a week the delivery ledger cannot check,
   because it is missing or no longer reaches back over the week. The report
   is JSON on stdout: counts,
   ids and project keys, never a finding, rule or note text. It claims no
   state owner, writes nothing under the state directory and needs no Viewer. */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { weeklyReport, type MetricsInput, type MetricsPipeline, type MetricsWindow } from "../src/lib/memory/weeklyMetrics";
import { ROLE_HISTORY_COLLECTION, rowsWithCollectedHistory } from "../src/lib/memory/roleHistoryRows";
import { projectMemoryTrial, validMemoryProject } from "../src/lib/memory/source";
import { projectAliasResolver } from "../src/lib/projects/aliases";
import { readProjectDocument, projectAliasStore } from "../src/lib/projects/persistence";
import { WORKTREE_RECOVERY_COLLECTION } from "../src/lib/projects/worktreeRecoveryStore";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface MetricsArgs {
  stateDir: string;
  project?: string;
  baseline?: MetricsWindow;
  windows: MetricsWindow[];
  deployments: string[];
  heldChanges: string[];
  now: string;
}

function windowArg(value: string | undefined, flag: string): MetricsWindow {
  const [from, to] = (value ?? "").split("/");
  if (!from || !to || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || Date.parse(from) >= Date.parse(to)) throw Error(`${flag} needs FROM/TO as two ISO times, FROM before TO`);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

export function parseArgs(argv: readonly string[]): MetricsArgs {
  const args: MetricsArgs = { stateDir: "", windows: [], deployments: [], heldChanges: [], now: new Date().toISOString() };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i], value = argv[i + 1];
    if (flag === "--state-dir" && value) { args.stateDir = value; i += 1; }
    else if (flag === "--project" && validMemoryProject(value) && !value.startsWith("-") && args.project === undefined) { args.project = value; i += 1; }
    else if (flag === "--baseline") { args.baseline = windowArg(value, flag); i += 1; }
    else if (flag === "--window") { args.windows.push(windowArg(value, flag)); i += 1; }
    else if (flag === "--deployments" && value) { args.deployments.push(value); i += 1; }
    else if (flag === "--held-change" && value && Number.isFinite(Date.parse(value))) { args.heldChanges.push(new Date(value).toISOString()); i += 1; }
    else if (flag === "--now" && value && Number.isFinite(Date.parse(value))) { args.now = new Date(value).toISOString(); i += 1; }
    else throw Error(`unknown or incomplete argument: ${flag}`);
  }
  if (!args.stateDir) throw Error("--state-dir is required");
  if (!!args.baseline !== args.windows.length > 0) throw Error("give --baseline with at least one --window, or neither");
  return args;
}

/** Windows from the switch record: baseline = the press minus 7 days; trial weeks from drainedAt. */
export function derivedWindows(source: { importStartedAt?: string; drainedAt?: string } | null, now: string): { baseline: MetricsWindow; windows: MetricsWindow[] } {
  if (!source?.importStartedAt) throw Error("memory-source.json has no switch press; give --baseline and --window");
  const press = Date.parse(source.importStartedAt);
  const baseline = { from: new Date(press - 7 * DAY_MS).toISOString(), to: new Date(press).toISOString(), label: "baseline" };
  const windows: MetricsWindow[] = [];
  if (source.drainedAt) {
    for (let start = Date.parse(source.drainedAt); start + 7 * DAY_MS <= Date.parse(now); start += 7 * DAY_MS) {
      windows.push({ from: new Date(start).toISOString(), to: new Date(start + 7 * DAY_MS).toISOString(), label: `trial ${windows.length + 1}` });
    }
  }
  return { baseline, windows };
}

/** VACUUM INTO a private copy; the live file is opened read-only and never written. */
function copyDatabase(file: string, directory: string, name: string): string | null {
  if (!fs.existsSync(file)) return null;
  const target = path.join(directory, name);
  const source = new Database(file, { readonly: true });
  try { source.run("VACUUM INTO ?", [target]); } finally { source.close(); }
  return target;
}

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

export function readMetricsInput(args: MetricsArgs, scratch: string): MetricsInput {
  const state = copyDatabase(path.join(args.stateDir, "state.sqlite"), scratch, "state.sqlite");
  const ledger = copyDatabase(path.join(args.stateDir, "role-memory", "delivery.sqlite"), scratch, "delivery.sqlite");
  const rows = (collections: string[]): Record<string, unknown>[] => {
    if (!state) return [];
    const db = new Database(state, { readonly: true });
    try {
      return db.query<{ value_json: string }, string[]>(`SELECT value_json FROM state_rows WHERE collection IN (${collections.map(() => "?").join(",")}) ORDER BY collection, row_key`)
        .all(...collections).map(row => JSON.parse(row.value_json) as Record<string, unknown>);
    } finally { db.close(); }
  };
  // A missing ledger or table is reported as such, never read as a week with no engine memory loaded.
  let deliveries: MetricsInput["deliveries"] = { unavailable: "missing-file" };
  if (ledger) {
    const db = new Database(ledger, { readonly: true });
    try {
      const table = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='deliveries'").get();
      deliveries = table ? db.query<{ body: string }, []>("SELECT body FROM deliveries ORDER BY sequence").all().map(row => JSON.parse(row.body)) : { unavailable: "missing-table" };
    } finally { db.close(); }
  }
  const deploymentFiles = args.deployments.length ? args.deployments : [path.join(args.stateDir, "self-update", "deployments.json")];
  const deployments = deploymentFiles.flatMap(file => { const value = readJson(file); return Array.isArray(value) ? value : []; });
  return {
    pipelines: rows(["pipelines", "pipelines_archive"]) as unknown as MetricsPipeline[],
    memory: rowsWithCollectedHistory(rows(["role_memory"]), () => rows([ROLE_HISTORY_COLLECTION])),
    imports: rows(["role_memory_import"]),
    deliveries,
    deployments,
    workerLimit: readJson(path.join(args.stateDir, "worker-limit.json")) as MetricsInput["workerLimit"],
    heldChanges: args.heldChanges,
  };
}

function reportProject(stateDir: string, scratch: string, requested: string) {
  const legacy = path.join(stateDir, "project-aliases.json");
  if (fs.existsSync(legacy)) fs.copyFileSync(legacy, path.join(scratch, "project-aliases.json"));
  const saved = readProjectDocument(projectAliasStore, "project-aliases.json", scratch);
  const snapshot = { ...saved, aliases: { ...saved.aliases } };
  const state = path.join(scratch, "state.sqlite");
  if (fs.existsSync(state)) {
    const db = new Database(state, { readonly: true });
    try {
      const recovered = db.query<{ value_json: string }, [string]>("SELECT value_json FROM state_rows WHERE collection = ?").all(WORKTREE_RECOVERY_COLLECTION);
      for (const { value_json } of recovered) {
        const row = JSON.parse(value_json) as { source: string; target: string };
        snapshot.aliases[row.source] = row.target;
      }
    } finally { db.close(); }
  }
  const canonical = projectAliasResolver(snapshot);
  const key = canonical(requested);
  const trial = [key, ...Object.keys(snapshot.aliases).filter(alias => alias !== key && canonical(alias) === key)]
    .map(candidate => projectMemoryTrial(candidate, stateDir)).find(Boolean);
  return { key, canonical, trial, endedAt: trial?.undo?.at };
}

export function run(argv: readonly string[]) {
  const args = parseArgs(argv);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-weekly-"));
  try {
    const input = readMetricsInput(args, scratch);
    const project = args.project ? reportProject(args.stateDir, scratch, args.project) : undefined;
    if (args.baseline) return weeklyReport(input, args.baseline, args.windows, args.now, project);
    if (!project) {
      const source = readJson(path.join(args.stateDir, "memory-source.json")) as Parameters<typeof derivedWindows>[0];
      const { baseline, windows } = derivedWindows(source, args.now);
      return weeklyReport(input, baseline, windows, args.now);
    }
    if (!project.trial || project.trial.failed) throw Error("project has no recorded trial; give --baseline and --window for an explicit comparison");
    const source = project.trial.source;
    const week = 7 * DAY_MS;
    const throughFirstWeek = source.drainedAt ? new Date(Date.parse(source.drainedAt) + week).toISOString() : args.now;
    const { baseline, windows } = derivedWindows(source, throughFirstWeek);
    return weeklyReport(input, baseline, windows, args.now, project);
  } finally {
    // Only the directory this run created.
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try { process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)), null, 2)}\n`); }
  catch (error) { process.stderr.write(`memory-weekly-metrics: ${(error as Error).message}\n`); process.exit(2); }
}
