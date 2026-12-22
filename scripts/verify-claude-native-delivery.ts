#!/usr/bin/env bun
/* #2742: verify that one Claude Code release keeps the identity of every input
 * written during a running turn, before Delegatus writes such inputs to it.
 *
 *   bash scripts/gate-slot.sh bun scripts/verify-claude-native-delivery.ts
 *   bash scripts/gate-slot.sh bun scripts/verify-claude-native-delivery.ts --binary /path/to/claude
 *
 * It runs every installed-CLI case of claudeStreamBrokerHost.nativeQueue.test.ts
 * against that binary in private directories, with a loopback Messages API and
 * synthetic authentication. The release needs no prior admission. Exit status is
 * the verdict: 0 only when every condition below is proven. The report is
 * printed as JSON and written to LLV_EVIDENCE_DIR when that is set. Admission
 * itself stays a reviewed edit of CLAUDE_NATIVE_DELIVERY_VERSIONS. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NATIVE_DELIVERY_TEST = "src/lib/runtime/claudeStreamBrokerHost.nativeQueue.test.ts";

const queue = (mode: string) => `installed Claude queue protocol with loopback API: ${mode}`;
const busy = (admission: string) => `installed Claude keeps a running tool call when the operator sends to the busy turn (admission: ${admission})`;
const combined = (membership: "reported" | "omitted") => `combined B/C boundary ends running ownership (membership: ${membership})`;
const boundary = (mode: string) => `installed CLI boundary control: ${mode}`;
const restart = (cut: string) => `native Viewer delivery-controller process restart preserves ${cut} originals`;

/** The acceptance of #2742, each condition with the installed-CLI cases that prove it. */
export const NATIVE_DELIVERY_CONDITIONS: ReadonlyArray<{ condition: string; cases: readonly string[] }> = [
  { condition: "every queued input keeps its own identity, also in a combined replay",
    cases: [queue("combined-replay"), combined("reported"), busy("native"), busy("native-adjacent"), busy("native-seat-adjacent")] },
  { condition: "a result closes exactly the inputs that belong to it",
    cases: [combined("reported"), queue("native-enabled"), boundary("late-membership"), "installed CLI burst retains terminal ownership"] },
  { condition: "repeated batches",
    cases: [busy("native"), busy("native-seat"), queue("native-evidence")] },
  { condition: "delayed consumption",
    cases: [boundary("late-membership"), queue("native-enabled")] },
  { condition: "interruption",
    cases: [queue("native-enabled-interruption"), queue("native-evidence-interruption"), queue("native-enabled-error")] },
  { condition: "permission answers and cancellation",
    cases: ["allow", "deny", "cancel"].flatMap(answer => [queue(`native-enabled-permission-${answer}`), boundary(`next-permission-${answer}`)]) },
  { condition: "restart",
    cases: [queue("native-enabled-restart"), queue("native-evidence-restart"), restart("completed"), restart("unconfirmed"),
      restart("held-response"), restart("running-tool")] },
  { condition: "operation ids, original receipts and image payloads are preserved",
    cases: [queue("native-enabled"), queue("native-evidence"), restart("completed"), busy("native")] },
  { condition: "ambiguous evidence stays unconfirmed and causes no second write",
    cases: [combined("omitted"), busy("native-ambiguous"), queue("native-evidence-review-omitted"), queue("native-evidence-review-invalid"), restart("unconfirmed")] },
  { condition: "running state follows CLI result boundaries and a later send is written once",
    cases: [combined("reported"), busy("native"), queue("native-enabled")] },
  { condition: "without admission a message waits for the end of the turn",
    cases: [queue("serialized-delivery"), queue("guarded-delivery"), busy("contained"), busy("contained-seat")] },
];

/** Independent parts of the file, run side by side. The last takes every name
 * the others leave, so each case belongs to exactly one part. */
const PROTOCOL = "installed Claude queue protocol with loopback API: ", BUSY = "installed Claude keeps a running tool call", LIFECYCLE = "(?:images|restart|interruption|permission-)";
const INSTALLED = "(?:combined B/C|installed CLI|native Viewer|idle contained)";
export const SHARDS = [
  `^${PROTOCOL}native-evidence`, `^${PROTOCOL}native-enabled`, `^${PROTOCOL}${LIFECYCLE}`,
  `^${BUSY}`, `^${INSTALLED}`, `^(?!${PROTOCOL}(?:native-evidence|native-enabled|${LIFECYCLE})|${BUSY}|${INSTALLED})`,
];

export type CaseOutcome = "passed" | "failed" | "skipped";

/** Outcomes by test name from Bun's JUnit report. A name reported twice keeps its worst outcome. */
export function readOutcomes(xml: string): Map<string, CaseOutcome> {
  const decode = (text: string) => text.replace(/&(quot|apos|lt|gt|amp|#(\d+));/g, (_, name: string, code?: string) =>
    code ? String.fromCodePoint(Number(code)) : ({ quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" } as Record<string, string>)[name]!);
  const rank = { passed: 0, skipped: 1, failed: 2 };
  const outcomes = new Map<string, CaseOutcome>();
  for (const [, attributes, body] of xml.matchAll(/<testcase\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = /\bname="([^"]*)"/.exec(attributes!)?.[1];
    if (name === undefined) continue;
    const outcome: CaseOutcome = /<(?:failure|error)\b/.test(body ?? "") ? "failed" : /<skipped\b/.test(body ?? "") ? "skipped" : "passed";
    const known = outcomes.get(decode(name));
    if (!known || rank[outcome] > rank[known]) outcomes.set(decode(name), outcome);
  }
  return outcomes;
}

/** A condition is proven when each of its cases ran and passed. An absent or
 * skipped case leaves it unproven, and so does any other failure in the file. */
export function judgeNativeDelivery(outcomes: ReadonlyMap<string, CaseOutcome>) {
  const conditions = NATIVE_DELIVERY_CONDITIONS.map(({ condition, cases }) => {
    const unproven = [...new Set(cases)].filter(name => outcomes.get(name) !== "passed")
      .map(name => ({ case: name, outcome: outcomes.get(name) ?? "absent" }));
    return { condition, proven: unproven.length === 0, unproven };
  });
  const failed = [...outcomes].filter(([, outcome]) => outcome === "failed").map(([name]) => name);
  return { proven: failed.length === 0 && conditions.every(row => row.proven), conditions, failed };
}

async function main(argv: string[]): Promise<number> {
  const usage = "usage: bun scripts/verify-claude-native-delivery.ts [--binary <claude>]";
  if (argv.length !== 0 && (argv.length !== 2 || argv[0] !== "--binary" || !argv[1])) { console.error(usage); return 2; }
  const found = argv[1] ?? process.env.LLV_CLAUDE_BINARY ?? Bun.which("claude");
  if (!found) { console.error(`no Claude binary found\n${usage}`); return 2; }
  const binary = fs.realpathSync(found);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-check-"));
  try {
    const dir = (name: string) => { const file = path.join(root, name); fs.mkdirSync(file); return file; };
    // Nothing of the caller's accounts, provider settings or live state reaches the check.
    const environment = (shard: string) => {
      dir(shard);
      const own = (name: string) => dir(path.join(shard, name));
      const home = own("home");
      return { NODE_ENV: "test" as const, LANG: process.env.LANG ?? "C.UTF-8", PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
        HOME: home, XDG_CONFIG_HOME: own("config"), XDG_CACHE_HOME: own("cache"), XDG_DATA_HOME: own("data"), TMPDIR: own("tmp"),
        LLV_STATE_DIR: own("state"), LLV_TEST_STARTUP_HOME: home, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_GATE_RUNNER: "off",
        LLV_CLAUDE_BINARY: binary, LLV_CLAUDE_NATIVE_CANDIDATE: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
    };
    const version = Bun.spawnSync([binary, "--version"], { cwd: root, env: environment("version") }).stdout.toString().match(/\b\d+\.\d+\.\d+\b/)?.[0];
    if (!version) { console.error("the binary reports no version"); return 2; }
    const outcomes = new Map<string, CaseOutcome>();
    const exits = await Promise.all(SHARDS.map(async (selection, index) => {
      const report = path.join(root, `result-${index}.xml`);
      const child = Bun.spawn([process.execPath, "test", "--timeout=60000", `./${NATIVE_DELIVERY_TEST}`, "-t", selection,
        "--reporter=junit", "--reporter-outfile", report],
      { cwd: path.resolve(import.meta.dir, ".."), env: environment(`shard-${index}`), stdin: "ignore", stdout: 2, stderr: 2 });
      const code = await child.exited;
      const names = new RegExp(selection);
      // Bun reports the cases a selection leaves out as skipped; their own shard reports them.
      for (const [name, outcome] of fs.existsSync(report) ? readOutcomes(fs.readFileSync(report, "utf8")) : []) {
        if (names.test(name)) outcomes.set(name, outcome);
      }
      return code;
    }));
    const exit = exits.find(code => code !== 0) ?? 0;
    const verdict = judgeNativeDelivery(outcomes);
    const { supportsClaudeNativeDelivery } = await import("../src/lib/runtime/claudeNativeDelivery");
    const count = (outcome: CaseOutcome) => [...outcomes.values()].filter(value => value === outcome).length;
    const proven = verdict.proven && exit === 0;
    const result = { version, sha256: createHash("sha256").update(fs.readFileSync(binary)).digest("hex"), proven,
      admitted: supportsClaudeNativeDelivery(version), exit, passed: count("passed"), failed: count("failed"), skipped: count("skipped"),
      conditions: verdict.conditions, failures: verdict.failed };
    const text = JSON.stringify(result, null, 2);
    console.log(text);
    if (process.env.LLV_EVIDENCE_DIR) {
      fs.mkdirSync(process.env.LLV_EVIDENCE_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.LLV_EVIDENCE_DIR, `claude-native-delivery-${version}.json`), `${text}\n`);
    }
    console.error(!proven ? `Claude Code ${version}: not proven; keep it out of CLAUDE_NATIVE_DELIVERY_VERSIONS`
      : result.admitted ? `Claude Code ${version}: proven and admitted`
      : `Claude Code ${version}: proven; add it to CLAUDE_NATIVE_DELIVERY_VERSIONS to admit it`);
    return proven ? 0 : 1;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
