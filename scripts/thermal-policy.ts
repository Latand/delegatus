/*
 * The machine's thermal policy for release helpers and watchdogs
 * (docs/thermal-policy.md). Seats and Legatus read the same policy in the
 * `resources` answer.
 *
 *   bun scripts/thermal-policy.ts show
 *     Print the effective policy and one current reading as JSON.
 *
 *   bun scripts/thermal-policy.ts check [--seconds N] [--interval-ms M] [--receipt FILE]
 *     Sample once, or every M ms (default 1000) for N seconds, against the
 *     policy. Exit 0 when nothing tripped. On the first stop print the
 *     thermal stop receipt (policy and reading) as JSON, also write it to
 *     FILE when given, and exit 3. Usage errors exit 2.
 */
import fs from "node:fs";
import path from "node:path";

import { readThermalReading, resolveThermalPolicy, thermalRoots, thermalStopReceipt, ThermalWindow } from "../src/lib/runtime/thermalPolicy";

const STOP_EXIT = 3;
const USAGE_EXIT = 2;

function usage(message: string): never {
  console.error(`thermal-policy: ${message}`);
  console.error("usage: thermal-policy.ts show | check [--seconds N] [--interval-ms M] [--receipt FILE]");
  process.exit(USAGE_EXIT);
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) usage(`${name} needs a value`);
  return value;
}

function number(value: string | undefined, name: string, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min) usage(`${name} must be a number of at least ${min}`);
  return parsed;
}

function writeAtomic(file: string, text: string): void {
  const target = path.resolve(file);
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, target);
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  const known = new Set(["--seconds", "--interval-ms", "--receipt"]);
  for (let index = 0; index < args.length; index += 2) {
    if (!known.has(args[index]!)) usage(`unknown argument ${args[index]}`);
  }
  const roots = thermalRoots();
  if (command === "show") {
    if (args.length) usage("show takes no arguments");
    console.log(JSON.stringify({ policy: resolveThermalPolicy({ roots }), reading: readThermalReading(roots) }, null, 2));
    return 0;
  }
  if (command !== "check") usage(command ? `unknown command ${command}` : "a command is required");
  const seconds = number(option(args, "--seconds"), "--seconds", 0, 0);
  const intervalMs = number(option(args, "--interval-ms"), "--interval-ms", 1000, 10);
  const receiptFile = option(args, "--receipt");
  const policy = resolveThermalPolicy({ roots });
  if (policy.override.status === "invalid") console.error(`thermal-policy: override ignored: ${policy.override.error}`);
  const window = new ThermalWindow(policy);
  const endAt = Date.now() + seconds * 1000;
  for (;;) {
    const evaluation = window.push(readThermalReading(roots));
    if (evaluation.stop) {
      const receipt = JSON.stringify(thermalStopReceipt(policy, evaluation), null, 2);
      if (receiptFile) writeAtomic(receiptFile, `${receipt}\n`);
      console.log(receipt);
      return STOP_EXIT;
    }
    if (Date.now() + intervalMs > endAt) break;
    await Bun.sleep(intervalMs);
  }
  console.log(JSON.stringify({ stop: null, policy: { sampleStopC: policy.sampleStopC, rollingStopC: policy.rollingStopC, windowSeconds: policy.windowSeconds, throttleDeltaStop: policy.throttleDeltaStop, load1Stop: policy.load1Stop } }));
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
