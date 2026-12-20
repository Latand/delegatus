import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appDirIn } from "../../../bin/appDir.mjs";
import { machineHome } from "./cpuAdmission";

/*
 * The per-machine thermal policy: when a heavy check must stop because the
 * CPU runs hot (docs/thermal-policy.md).
 *
 * The thresholds derive from the CPU's own critical temperature (hwmon
 * `temp*_crit`), so a machine with another CPU gets other numbers without a
 * code change. The operator overrides any of them per machine in
 * `thermal-policy.json` in the state directory. Release helpers read the
 * policy through `scripts/thermal-policy.ts`, and seats and Legatus through
 * the `resources` read, so every reader quotes one set of numbers.
 *
 * This module decides and records stops. Pausing and resuming heavy work in
 * response is the cooling regulator's job, which reads the same policy.
 */

export const THERMAL_POLICY_FILE_NAME = "thermal-policy.json";

/** Offsets below the critical temperature, the window and the counters. */
export const THERMAL_DERIVATION = {
  /** A single package reading at or above `crit - 1` stops. */
  sampleOffsetC: 1,
  /** The rolling average above `crit - 8` stops. */
  rollingOffsetC: 8,
  windowSeconds: 90,
  /** More package throttle events than this within the window stop. */
  throttleDeltaStop: 50,
  /** A one-minute load average at or above this stops. */
  load1Stop: 20,
  /** Used when no sensor reports a critical temperature. */
  assumedCritC: 100,
} as const;

export interface ThermalThresholds {
  /** Stop when one package reading is at or above this, °C. */
  sampleStopC: number;
  /** Stop when the average over `windowSeconds` is above this, °C. */
  rollingStopC: number;
  windowSeconds: number;
  /** Stop when package throttle events grow by more than this within the window. */
  throttleDeltaStop: number;
  /** Stop when load1 is at or above this. */
  load1Stop: number;
}

export type CritSource = "hwmon" | "thermal-zone" | "assumed" | "override";

export interface ThermalOverrideStatus {
  file: string | null;
  status: "absent" | "applied" | "invalid" | "none-for-machine";
  /** The override section that applied: `machines.<key>` and/or `default`. */
  sections?: string[];
  fields?: string[];
  error?: string;
}

export interface ThermalPolicy extends ThermalThresholds {
  version: 1;
  machine: { id: string; source: "machine-id" | "hostname"; hostname: string };
  critC: number;
  critSource: CritSource;
  /** `derived` when no override field applied. */
  source: "derived" | "override";
  override: ThermalOverrideStatus;
}

export interface ThermalReading {
  sampledAt: string;
  /** Hottest CPU package, °C; null when no sensor answered. */
  packageC: number | null;
  /** Package throttle events since boot, summed over packages; null when absent. */
  throttleCount: number | null;
  load1: number | null;
}

export interface ThermalRoots {
  /** Filesystem root holding `sys`, `proc` and `etc`. `/` outside fixtures. */
  root: string;
}

/** `LLV_THERMAL_ROOT` points every sensor read at a synthetic tree in tests. */
export function thermalRoots(env: Readonly<Record<string, string | undefined>> = process.env): ThermalRoots {
  const root = env.LLV_THERMAL_ROOT;
  return { root: root && path.isAbsolute(root) ? root : "/" };
}

function readText(file: string): string | null {
  try { return fs.readFileSync(file, "utf8").trim(); } catch { return null; }
}

function readMilli(file: string): number | null {
  const text = readText(file);
  if (text === null || !/^-?\d+$/.test(text)) return null;
  return Number(text) / 1000;
}

function listDir(directory: string): string[] {
  try { return fs.readdirSync(directory).sort(); } catch { return []; }
}

const CPU_HWMON = new Set(["coretemp", "k10temp", "zenpower"]);
const CPU_ZONES = new Set(["x86_pkg_temp", "cpu-thermal", "cpu_thermal"]);

interface PackageSensor { input: string; crit: string }

/**
 * The CPU package sensors. Intel labels them `Package id N`; AMD's single
 * `Tctl`/`Tdie` reading is the package. A driver without labels counts every
 * input it has.
 */
function packageSensors(root: string): PackageSensor[] {
  const base = path.join(root, "sys", "class", "hwmon");
  const sensors: PackageSensor[] = [];
  for (const entry of listDir(base)) {
    const dir = path.join(base, entry);
    const name = readText(path.join(dir, "name"));
    if (!name || !CPU_HWMON.has(name)) continue;
    const inputs = listDir(dir).filter((file) => /^temp\d+_input$/.test(file));
    const labelled = inputs.map((file) => {
      const stem = file.replace(/_input$/, "");
      return { stem, label: readText(path.join(dir, `${stem}_label`)) ?? "" };
    });
    const packages = labelled.filter(({ label }) => /^Package id \d+$/.test(label) || /^T(ctl|die)$/.test(label));
    for (const { stem } of packages.length ? packages : labelled) {
      sensors.push({ input: path.join(dir, `${stem}_input`), crit: path.join(dir, `${stem}_crit`) });
    }
  }
  return sensors;
}

function zoneCrit(root: string): number | null {
  const base = path.join(root, "sys", "class", "thermal");
  let lowest: number | null = null;
  for (const entry of listDir(base).filter((name) => name.startsWith("thermal_zone"))) {
    const dir = path.join(base, entry);
    if (!CPU_ZONES.has(readText(path.join(dir, "type")) ?? "")) continue;
    for (const file of listDir(dir).filter((name) => /^trip_point_\d+_type$/.test(name))) {
      if (readText(path.join(dir, file)) !== "critical") continue;
      const value = readMilli(path.join(dir, file.replace(/_type$/, "_temp")));
      if (value !== null && value > 0 && (lowest === null || value < lowest)) lowest = value;
    }
  }
  return lowest;
}

/** The lowest critical temperature any CPU package reports, and where it came from. */
export function readCriticalTemperature(roots: ThermalRoots = thermalRoots()): { critC: number; critSource: CritSource } {
  const crits = packageSensors(roots.root).map((sensor) => readMilli(sensor.crit)).filter((value): value is number => value !== null && value > 0);
  if (crits.length) return { critC: Math.min(...crits), critSource: "hwmon" };
  const zone = zoneCrit(roots.root);
  if (zone !== null) return { critC: zone, critSource: "thermal-zone" };
  return { critC: THERMAL_DERIVATION.assumedCritC, critSource: "assumed" };
}

/** The thresholds a critical temperature implies before any override. */
export function deriveThresholds(critC: number): ThermalThresholds {
  return {
    sampleStopC: critC - THERMAL_DERIVATION.sampleOffsetC,
    rollingStopC: critC - THERMAL_DERIVATION.rollingOffsetC,
    windowSeconds: THERMAL_DERIVATION.windowSeconds,
    throttleDeltaStop: THERMAL_DERIVATION.throttleDeltaStop,
    load1Stop: THERMAL_DERIVATION.load1Stop,
  };
}

export function readMachine(roots: ThermalRoots = thermalRoots()): ThermalPolicy["machine"] {
  const hostname = roots.root === "/" ? os.hostname() : readText(path.join(roots.root, "etc", "hostname")) ?? "localhost";
  for (const file of [path.join("etc", "machine-id"), path.join("var", "lib", "dbus", "machine-id")]) {
    const id = readText(path.join(roots.root, file));
    if (id && /^[0-9a-f]{32}$/i.test(id)) return { id: id.toLowerCase(), source: "machine-id", hostname };
  }
  return { id: hostname, source: "hostname", hostname };
}

/* ── the override file ─────────────────────────────────────────────── */

type OverrideFields = Partial<ThermalThresholds> & { critC?: number };

const FIELD_RANGES: Record<keyof OverrideFields, { min: number; max: number; integer: boolean }> = {
  critC: { min: 40, max: 150, integer: false },
  sampleStopC: { min: 30, max: 150, integer: false },
  rollingStopC: { min: 30, max: 150, integer: false },
  windowSeconds: { min: 10, max: 3600, integer: true },
  throttleDeltaStop: { min: 0, max: 1_000_000, integer: true },
  load1Stop: { min: 0.1, max: 10_000, integer: false },
};

function parseSection(value: unknown, where: string): OverrideFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} must be an object`);
  const fields: OverrideFields = {};
  for (const [key, raw] of Object.entries(value)) {
    const range = FIELD_RANGES[key as keyof OverrideFields];
    if (!range) throw new Error(`${where}.${key} is not a thermal policy field`);
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < range.min || raw > range.max || (range.integer && !Number.isInteger(raw))) {
      throw new Error(`${where}.${key} must be ${range.integer ? "an integer" : "a number"} from ${range.min} to ${range.max}`);
    }
    fields[key as keyof OverrideFields] = raw;
  }
  return fields;
}

interface OverrideFile { default?: OverrideFields; machines: Record<string, OverrideFields> }

export function parseOverrideFile(text: string): OverrideFile {
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("the file must hold a JSON object");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["version", "default", "machines"].includes(key)) throw new Error(`${key} is not a top-level field`);
  }
  if (record.version !== 1) throw new Error("version must be 1");
  const machines: Record<string, OverrideFields> = {};
  if (record.machines !== undefined) {
    if (!record.machines || typeof record.machines !== "object" || Array.isArray(record.machines)) throw new Error("machines must be an object");
    for (const [key, section] of Object.entries(record.machines)) machines[key] = parseSection(section, `machines.${key}`);
  }
  return { ...(record.default !== undefined ? { default: parseSection(record.default, "default") } : {}), machines };
}

/**
 * Where the override lives: the operator's state directory, found from the
 * account's passwd home so a helper an agent runs under a sandboxed HOME or
 * state directory reads the same file as the Viewer. Under `bun test` the
 * isolated `LLV_STATE_DIR` holds it, or there is none.
 */
export function thermalPolicyFile(env: Readonly<Record<string, string | undefined>> = process.env, home?: () => string): string | null {
  if (env.LLV_THERMAL_POLICY_FILE) return path.resolve(env.LLV_THERMAL_POLICY_FILE);
  if (env.NODE_ENV === "test") return env.LLV_STATE_DIR ? path.join(env.LLV_STATE_DIR, THERMAL_POLICY_FILE_NAME) : null;
  const passwdHome = (home ?? machineHome)();
  return path.join(appDirIn(path.join(passwdHome, ".config")), "state", THERMAL_POLICY_FILE_NAME);
}

/* ── resolution ────────────────────────────────────────────────────── */

export interface ResolveOptions {
  roots?: ThermalRoots;
  /** The override file; null means none. */
  file?: string | null;
}

export function resolveThermalPolicy(options: ResolveOptions = {}): ThermalPolicy {
  const roots = options.roots ?? thermalRoots();
  const file = options.file === undefined ? thermalPolicyFile() : options.file;
  const machine = readMachine(roots);
  const measured = readCriticalTemperature(roots);
  let override: ThermalOverrideStatus = { file, status: "absent" };
  let fields: OverrideFields = {};
  let text: string | null = null;
  try { text = file === null ? null : readOverrideText(file); }
  catch (error) { override = { file, status: "invalid", error: (error as Error).message }; }
  if (text !== null && file !== null) {
    try {
      const parsed = parseOverrideFile(text);
      const sections: string[] = [];
      if (parsed.default) sections.push("default");
      const machineKey = [machine.id, machine.hostname].find((key) => parsed.machines[key]);
      if (machineKey) sections.push(`machines.${machineKey}`);
      fields = { ...parsed.default, ...(machineKey ? parsed.machines[machineKey] : {}) };
      override = sections.length
        ? { file, status: "applied", sections, fields: Object.keys(fields).sort() }
        : { file, status: "none-for-machine" };
    } catch (error) {
      // A broken file is ignored as a whole, never half-applied: the derived
      // policy stands and every reader sees the reason.
      override = { file, status: "invalid", error: error instanceof Error ? error.message : String(error) };
      fields = {};
    }
  }
  const critC = fields.critC ?? measured.critC;
  const critSource: CritSource = fields.critC !== undefined ? "override" : measured.critSource;
  const derived = deriveThresholds(critC);
  const thresholds: ThermalThresholds = {
    sampleStopC: fields.sampleStopC ?? derived.sampleStopC,
    rollingStopC: fields.rollingStopC ?? derived.rollingStopC,
    windowSeconds: fields.windowSeconds ?? derived.windowSeconds,
    throttleDeltaStop: fields.throttleDeltaStop ?? derived.throttleDeltaStop,
    load1Stop: fields.load1Stop ?? derived.load1Stop,
  };
  return {
    version: 1, machine, critC, critSource, ...thresholds,
    source: Object.keys(fields).length ? "override" : "derived",
    override,
  };
}

function readOverrideText(file: string): string | null {
  try { return fs.readFileSync(file, "utf8"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`the file could not be read (${code ?? "error"})`);
  }
}

/* ── readings and stops ────────────────────────────────────────────── */

function throttleCount(root: string): number | null {
  const base = path.join(root, "sys", "devices", "system", "cpu");
  const perPackage = new Map<string, number>();
  for (const cpu of listDir(base).filter((name) => /^cpu\d+$/.test(name))) {
    const count = readText(path.join(base, cpu, "thermal_throttle", "package_throttle_count"));
    if (count === null || !/^\d+$/.test(count)) continue;
    const packageId = readText(path.join(base, cpu, "topology", "physical_package_id")) ?? "0";
    if (!perPackage.has(packageId)) perPackage.set(packageId, Number(count));
  }
  return perPackage.size ? [...perPackage.values()].reduce((sum, value) => sum + value, 0) : null;
}

export function readThermalReading(roots: ThermalRoots = thermalRoots(), now: () => number = Date.now): ThermalReading {
  const temps = packageSensors(roots.root).map((sensor) => readMilli(sensor.input)).filter((value): value is number => value !== null);
  const loadText = readText(path.join(roots.root, "proc", "loadavg"));
  const load1 = loadText ? Number(loadText.split(/\s+/)[0]) : NaN;
  return {
    sampledAt: new Date(now()).toISOString(),
    packageC: temps.length ? Math.max(...temps) : null,
    throttleCount: throttleCount(roots.root),
    load1: Number.isFinite(load1) ? load1 : null,
  };
}

export type ThermalStopRule = "sample" | "rolling" | "throttle" | "load1";

export interface ThermalEvaluation {
  stop: ThermalStopRule | null;
  reason: string | null;
  reading: ThermalReading & {
    /** Average package temperature over the covered part of the window. */
    rollingAverageC: number | null;
    /** Seconds of the window the samples cover; the rolling rule needs all of it. */
    windowCoveredSeconds: number;
    /** Throttle events within the covered window; null without a counter. */
    throttleDelta: number | null;
  };
}

/**
 * The stop rules over a stream of readings. One instance per watcher: the
 * rolling average and the throttle delta need the window's history.
 */
export class ThermalWindow {
  private samples: { at: number; packageC: number | null; throttleCount: number | null }[] = [];
  constructor(private readonly policy: ThermalThresholds) {}

  push(reading: ThermalReading): ThermalEvaluation {
    const at = Date.parse(reading.sampledAt);
    const lastCount = this.samples.findLast((sample) => sample.throttleCount !== null)?.throttleCount ?? null;
    // A counter that went backwards was reset; history before it says nothing.
    if (reading.throttleCount !== null && lastCount !== null && reading.throttleCount < lastCount) this.samples = [];
    this.samples.push({ at, packageC: reading.packageC, throttleCount: reading.throttleCount });
    const windowMs = this.policy.windowSeconds * 1000;
    // Keep one sample at or before the window's start so coverage can reach it.
    while (this.samples.length > 1 && this.samples[1]!.at <= at - windowMs) this.samples.shift();
    const first = this.samples[0]!;
    const covered = Math.min(this.policy.windowSeconds, Math.max(0, (at - first.at) / 1000));
    const temps = this.samples.map((sample) => sample.packageC).filter((value): value is number => value !== null);
    const rollingAverageC = temps.length ? Math.round(temps.reduce((sum, value) => sum + value, 0) / temps.length * 100) / 100 : null;
    // A sample that missed the counter does not end the delta's history.
    const baseCount = this.samples.find((sample) => sample.throttleCount !== null)?.throttleCount ?? null;
    const throttleDelta = reading.throttleCount !== null && baseCount !== null ? reading.throttleCount - baseCount : null;
    const evaluated = { ...reading, rollingAverageC, windowCoveredSeconds: covered, throttleDelta };
    const policy = this.policy;
    let stop: ThermalStopRule | null = null;
    let reason: string | null = null;
    if (reading.packageC !== null && reading.packageC >= policy.sampleStopC) {
      stop = "sample"; reason = `package ${reading.packageC} °C reached the ${policy.sampleStopC} °C sample stop`;
    } else if (rollingAverageC !== null && covered >= policy.windowSeconds && rollingAverageC > policy.rollingStopC) {
      stop = "rolling"; reason = `${policy.windowSeconds} s average ${rollingAverageC} °C is above the ${policy.rollingStopC} °C rolling stop`;
    } else if (throttleDelta !== null && throttleDelta > policy.throttleDeltaStop) {
      stop = "throttle"; reason = `${throttleDelta} throttle events in ${Math.round(covered)} s exceed ${policy.throttleDeltaStop} per ${policy.windowSeconds} s`;
    } else if (reading.load1 !== null && reading.load1 >= policy.load1Stop) {
      stop = "load1"; reason = `load1 ${reading.load1} reached the ${policy.load1Stop} stop`;
    }
    return { stop, reason, reading: evaluated };
  }
}

export interface ThermalStopReceipt {
  kind: "thermal-stop";
  version: 1;
  at: string;
  rule: ThermalStopRule;
  reason: string;
  policy: ThermalPolicy;
  reading: ThermalEvaluation["reading"];
}

/** The record every thermal stop leaves: the policy in force and what was read. */
export function thermalStopReceipt(policy: ThermalPolicy, evaluation: ThermalEvaluation): ThermalStopReceipt {
  if (!evaluation.stop || !evaluation.reason) throw new Error("a thermal stop receipt needs a stop");
  return {
    kind: "thermal-stop", version: 1, at: evaluation.reading.sampledAt,
    rule: evaluation.stop, reason: evaluation.reason, policy, reading: evaluation.reading,
  };
}

/** The `resources` section: the policy and one current reading. Never throws. */
export function thermalPolicySection(options: ResolveOptions = {}): { policy: ThermalPolicy; reading: ThermalReading } | { error: string } {
  try {
    const policy = resolveThermalPolicy(options);
    return { policy, reading: readThermalReading(options.roots ?? thermalRoots()) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
