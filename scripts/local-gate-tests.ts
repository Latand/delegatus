import { hasActiveGateSandbox, recordGateSandbox, releaseGateSandbox } from "./gateSandboxRecords";
import { gateTaskDiagnostics } from "./gate-tasks";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";
import { decodeXML } from "entities";
import { SaxesParser } from "saxes";
import { gateInputSnapshot, gateTemporaryRoot, ISOLATED_DIRECTORY_KEYS, injectionTestPin, isolatedEnvironment, SUPERVISOR_MARGIN_MS } from "./local-gate";
import { cacheDirectory, checkInputEnvironment, environmentFingerprint, fileFingerprint, fingerprint, GateCache, gateToolFiles, installedFingerprint, workingInputsFingerprint } from "./gate-cache";
import { decisiveRefusal } from "../src/lib/pipelines/publication";
import { registrationFingerprints } from "./test-registration-evidence";
import { cpuWaitBudget } from "../src/lib/runtime/cpuAdmissionBudget";
import { OWNED_PROCESS_REPORT } from "../src/lib/testing/ownedProcessReport";
import { ownedTestCleanupRefusal, singleTestLine } from "./touched-test-output";
import { claimDescendantTestSlots, comparisonFileWorkers, DESCENDANT_TEST_ROOT_ENV, DESCENDANT_TEST_SLOTS_ENV, effectiveTestRunnerCap, nestedComparisonFile, nestedReservation, nestedWorkerLimit, sharesPortableRunner, TEST_RUNNER_CAP_ENV, TEST_RUNNER_PROTOCOL, testRunnerCap, TestRunnerSlots } from "./gate-test-slots";

export { comparisonFileWorkers, nestedComparisonFile };

export interface TestSite { file: string; suite: string; suitePath?: string[]; name: string; kind: "test" | "error"; occurrence?: number; selection?: string; provenance?: string; comparisonProvenance?: string; identity?: string; ambiguous?: boolean; registration?: string; sourceLine?: number; registrationFingerprint?: string; registrationIdentity?: string; registrationSource?: string }
export interface TestRun { failures: TestSite[]; passed: TestSite[]; skipped?: TestSite[]; elapsedMs: number; completed: string[]; selections?: Record<string, string>; incomplete?: Record<string, string> }
const escapedTemporaryRoot = path.join(gateTemporaryRoot(), "delegatus-test-comparison-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const privateTestRoot = new RegExp(`${escapedTemporaryRoot}[a-zA-Z0-9]{6}[/\\\\]test-[a-zA-Z0-9]{6}`, "g");
const diagnosticName = (site: TestSite) => site.kind === "error" ? site.name.replace(privateTestRoot, "<sandbox>") : site.name;
const normalizeMembers = (members: string, format: RegExp) => {
  const identities = members.split(", ");
  return identities.every(identity => format.test(identity)) ? identities.map(() => "<child>").join(", ") : members;
};
const scopedIdentity = /^\d+ \((?:\d+:\d+|null)\)$/;
const normalizedOwnedIdentities = (text: string) => text
  .replace(/((?:owned runner: surviving owned processes|owned test scope children survived teardown): )(.*)$/gm,
    (_whole, prefix: string, members: string) => prefix + normalizeMembers(members, scopedIdentity))
  .replace(/(owned test children survived teardown: )(.*?)(; guardian=)/g,
    (_whole, prefix: string, members: string, guardian: string) => prefix + normalizeMembers(members, /^\d+$/) + guardian);

type SourceDiff = (file: string) => string;

// Zero-context hunks describe exactly which head lines have no predecessor.
// A deletion's zero-length range points to the line *before* the gap.
function baseFrameLine(diff: string, line: number): string {
  let delta = 0;
  for (const hunk of diff.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const removed = Number(hunk[1] ?? 1), added = Number(hunk[3] ?? 1);
    const start = Number(hunk[2]) + (added === 0 ? 1 : 0);
    if (line < start) break;
    if (line < start + added) return "<added-" + line + ">";
    delta += removed - added;
  }
  return String(line + delta);
}

// On GitHub Actions Bun repeats the exception and stack in a workflow
// annotation after the last frame. Ignore only a trailing copy for comparison.
function withoutBunAnnotation(provenance: string): string {
  const start = provenance.lastIndexOf("\n\n::error file=");
  if (start < 0) return provenance;
  const annotation = /^::error file=([^\n]+),line=(\d+),col=(\d+),title=/.exec(provenance.slice(start + 2));
  if (!annotation) return provenance;
  const diagnostic = provenance.slice(0, start);
  const [title, ...detail] = diagnostic.split("\n");
  // The normalized checkout can follow a chain of parent directories.
  const file = annotation[1]!.replace(/^(?:(?:\.\.\/)*\.\.)?<checkout>\//, "");
  const location = `<checkout>/${file}:${annotation[2]}:${annotation[3]}`;
  if (!detail.some(line => line.startsWith("      at ") && (line.endsWith(location) || line.endsWith(location + ")")))) return provenance;
  // With a single-line message Bun starts the annotation body with the
  // newline before the stack. A multiline message starts with its second line.
  const body = provenance.slice(start + 2 + annotation[0].length);
  const stack = detail.join("%0A");
  return body === `${title}::${stack}` || body === `${title}::%0A${stack}` ? diagnostic : provenance;
}

function betweenTestsProvenance(provenance: string, excerpt: string, root: string, sourceDiff: SourceDiff): string {
  // Bun prints the throw line and caret before the exception. A caller in
  // another file can share both coordinates. Check the source before deciding
  // where the stack ends and frame-shaped message text begins.
  const source = [...excerpt.matchAll(/^[ \t]*(\d+) \| ([^\r\n]*)\r?\n/gm)];
  const origin = source.at(-1);
  if (!origin || !/^[ \t]*\^[ \t]*\r?\n$/.test(excerpt.slice(origin.index + origin[0].length))) return provenance;
  const lines = provenance.split("\n");
  const frames = [];
  let match: { file: string; depth: number } | undefined;
  for (let i = lines.length - 1; i > 0; i--) {
    const frame = /^(      at (?:.+ \()?<checkout>\/([^\\\r\n]+):)(\d+)(:\d+\)?\r?)$/.exec(lines[i]!);
    if (!frame) {
      if (!lines[i]!.startsWith("      at ")) break;
      continue;
    }
    const file = frame[2]!;
    if (file.split("/").some(part => !part || part === "." || part === "..")) break;
    const line = Number(frame[3]);
    frames.push({ i, file, line, prefix: frame[1]!, suffix: frame[4]! });
    if (frame[3] !== origin[1]) continue;
    if (match?.file === file) continue;
    const target = path.join(root, file);
    if (!lstatSync(target, { throwIfNoEntry: false })?.isFile()
      || !realpathSync(target).startsWith(realpathSync(root) + path.sep)) return provenance;
    const contents = readFileSync(target, "utf8").split(/\r?\n/, line);
    if (!source.every(row => contents[Number(row[1]) - 1] === row[2])) continue;
    // The printed line is fixed. Recursion can repeat one site, but a second
    // matching file makes the boundary between message and stack ambiguous.
    if (match) return provenance;
    match = { file, depth: frames.length };
  }
  if (!match) return provenance;
  // A recursive call can repeat below the throw on the same line. Only
  // extend past identical callers to the throw itself. Frame-shaped message
  // text above it must remain literal.
  let depth = match.depth;
  const caller = frames[depth - 1]!;
  const name = /^      at ([\w$]+) \(/.exec(caller.prefix)?.[1];
  // Bun reports the one-based column of the callee. A call elsewhere
  // on the throw line may be in a branch that never ran.
  const column = Number(/^:(\d+)/.exec(caller.suffix)?.[1]);
  if (name && [...origin[2]!.matchAll(/([\w$]+)\s*\(/g)].some(call => call.index === column - 1 && call[1] === name)) {
    for (let j = depth; j < frames.length; j++) {
      const next = frames[j]!;
      if (next.i !== frames[j - 1]!.i - 1 || next.prefix !== caller.prefix || next.line !== caller.line) break;
      if (lines[next.i] === lines[caller.i]) continue;
      depth = j + 1;
      break;
    }
  }
  for (const entry of frames.slice(0, depth)) {
    lines[entry.i] = entry.prefix + baseFrameLine(sourceDiff(entry.file), entry.line) + entry.suffix;
  }
  return lines.join("\n");
}

// Keep the concrete identities in displayed evidence. A head/base comparison
// of the same survivor failure must not depend on the different PIDs allocated
// to those two isolated runs.
const key = (site: TestSite) => JSON.stringify([site.file, site.suitePath ?? site.suite,
  site.identity ?? (site.kind === "error" ? normalizedOwnedIdentities(diagnosticName(site))
    : diagnosticName(site)), site.kind, site.selection ?? "full",
  normalizedOwnedIdentities(site.comparisonProvenance ?? site.provenance ?? "")]);
const testIdentity = (site: TestSite) => [site.file, site.suitePath ?? site.suite, site.name, site.kind, site.selection ?? "full"];
const testNameKey = (site: TestSite) => JSON.stringify(testIdentity(site));
const occurrenceKey = (site: TestSite) => JSON.stringify([...testIdentity(site), site.occurrence ?? 0]);
const comparisonKey = (site: TestSite) => site.kind === "test" && site.occurrence !== undefined
  ? JSON.stringify([occurrenceKey(site), site.provenance ?? "", site.ambiguous === true]) : key(site);
const completedSiteKey = (site: TestSite) => site.kind === "test"
  ? testNameKey(site)
  : comparisonKey(site);
const registrationKey = (site: TestSite) => JSON.stringify([
  site.registrationFingerprint ? ["parsed", site.registrationFingerprint, site.registrationIdentity] : ["line", site.registration],
  site.occurrence ?? 0,
]);
const duplicateRowKey = (site: TestSite) => JSON.stringify([testNameKey(site), registrationKey(site)]);
const mergeObservedSites = (first: readonly TestSite[], retry: readonly TestSite[], identityOf = comparisonKey) => {
  const merged = [...first];
  const counts = new Map<string, number>();
  for (const site of first) counts.set(identityOf(site), (counts.get(identityOf(site)) ?? 0) + 1);
  const retryCounts = new Map<string, number>();
  for (const site of retry) retryCounts.set(identityOf(site), (retryCounts.get(identityOf(site)) ?? 0) + 1);
  for (const [identity, count] of retryCounts) {
    const missing = count - (counts.get(identity) ?? 0);
    if (missing > 0) merged.push(...retry.filter(site => identityOf(site) === identity).slice(-missing));
  }
  return merged;
};
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const MIN_PHASE_BUDGET_MS = 15 * 60_000;
const STANDARD_COMPARISON_MS = 40 * 60_000;
const MAX_COMPARISON_MS = 150 * 60_000;
const LARGE_SELECTION_THRESHOLD = 400;
const FILE_BUDGET_MS = 5 * 60 * 1000;
const BASELINE_FILE_WORKERS = 3;
/** Every base sample needs a checkout of its own. A comparison started by hand
 * in a stage holds one at a time beside the stage's worktree; a publication
 * step, whose TMPDIR is its own, may hold one per worker. */
const stageComparison = (env: NodeJS.ProcessEnv) => /[\\/]llv-(?:read-only-)?stage-[A-Za-z0-9]{6}[\\/]tmp[\\/]?$/.test(env.TMPDIR ?? "");

/** Resume the same growth rate for large batches, leaving one minimum
 * phase for the baseline even at the comparison ceiling. */
export function comparisonPhaseBudgetMs(fileCount: number): number {
  if (fileCount > LARGE_SELECTION_THRESHOLD) {
    return Math.min(MAX_COMPARISON_MS - MIN_PHASE_BUDGET_MS,
      STANDARD_COMPARISON_MS + Math.ceil((fileCount - LARGE_SELECTION_THRESHOLD) / 4) * 60_000);
  }
  return Math.min(STANDARD_COMPARISON_MS, MIN_PHASE_BUDGET_MS + Math.ceil(Math.max(0, fileCount - 30) / 4) * 60_000);
}

/** Charge setup to head so it cannot consume the baseline reserve. */
export function comparisonDeadlines(start: number, fileCount: number) {
  const headUntil = start + Math.max(STANDARD_COMPARISON_MS, comparisonPhaseBudgetMs(fileCount));
  const reserve = fileCount > LARGE_SELECTION_THRESHOLD ? MIN_PHASE_BUDGET_MS : 0;
  return { headUntil, comparisonDeadline: headUntil + reserve };
}

export const FLAKY_RERUNS = 3;
export const FLAKY_BUDGET_MS = 5 * 60 * 1000;
/** A large batch puts several long files into confirmation at once, and three
 * paired rounds of them cannot fit the ordinary budget. Give those selections
 * the time the comparison has left. The comparison deadline still ends it. */
export function confirmationBudgetMs(fileCount: number, remainingMs: number): number {
  return fileCount > LARGE_SELECTION_THRESHOLD ? Math.max(FLAKY_BUDGET_MS, remainingMs) : FLAKY_BUDGET_MS;
}
export class BudgetExhausted extends Error {
  partial?: TestRun;
}

export function comparatorEnding(error: unknown): { line: string; code: number } {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof BudgetExhausted
    ? { line: `touched-tests: no verdict: ${message}; nothing was judged`, code: 75 }
    : { line: `touched-tests: ${message}; gate error (blocking)`, code: 1 };
}

function assertWorkersSucceeded<T>(workers: readonly PromiseSettledResult<T>[], diagnostics: readonly string[] = []): asserts workers is readonly PromiseFulfilledResult<T>[] {
  const rejected = workers.filter((worker): worker is PromiseRejectedResult => worker.status === "rejected");
  if (!rejected.length) return;
  // Inspect every worker rejection, including siblings that have evidence
  // of a refusal when another worker exhausts the phase budget.
  if (diagnostics.length || rejected.some(worker => !(worker.reason instanceof BudgetExhausted))) {
    throw new Error([...rejected.map(worker => worker.reason instanceof Error ? worker.reason.message : String(worker.reason)), ...diagnostics].join("\n"));
  }
  throw rejected[0]!.reason;
}
const RUNNER_ERROR = "<runner error> ";
const isRunnerAbort = (site: TestSite) => site.kind === "error" && site.name.startsWith(RUNNER_ERROR);
const comparableSite = (site: TestSite) => !site.ambiguous && (!isRunnerAbort(site) || !!site.identity);
const normalizePaths = (text: string, root: string) => {
  // Bun reports annotation files relative to the Actions workspace. When
  // both directories share a parent, that path omits part of the checkout.
  const workspace = process.env.GITHUB_WORKSPACE;
  if (workspace && text.includes("::error file=")) {
    const relative = path.relative(workspace, root);
    if (relative) {
      const prefix = "::error file=" + relative + path.sep;
      text = text.split("\n").map(line => line.startsWith(prefix)
        ? "::error file=" + root + path.sep + line.slice(prefix.length) : line).join("\n");
    }
  }
  const checkout = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`${privateTestRoot.source}|${checkout}|[\\\\<>]`, "g");
  return text.replace(pattern, token => {
    if (token === "\\") return "\\\\";
    if (token === "<") return "\\x3c";
    if (token === ">") return "\\x3e";
    return token === root ? "<checkout>" : "<sandbox>";
  });
};
const taskMetrics = /^(gate-slot: )delegatus-gate-[0-9a-f-]+\.service: pids\.peak=(?:\d+|unavailable)(?: \(sampled lower bound\))?( pids\.max=(?:\d+|max|unavailable) pids\.events:max=0)$/m;
const queueTiming = /^gate-slot: (?:waiting for CPU admission queue SQLite lock \(deadline \d+ ms\)|CPU admission queue lock acquired after \d+ ms)\n/gm;
const testStatus = /^(\s*(?:\(pass\)|\(fail\)|\(skip\)|✓|✔|✗|×) .+) \[\d+(?:\.\d+)?ms\]$/gm;
export const runnerAbortIdentity = (evidence: string, status: string | number, runnerOutput = "") => JSON.stringify([
  status,
  evidence.replace(testStatus, "$1").replace(/^(Ran \d+ tests? across \d+ files?\.) \[\d+(?:\.\d+)?m?s\]$/gm, "$1"),
  runnerOutput.replace(queueTiming, "").replace(taskMetrics, "$1<owned-task>: pids.peak=<volatile>$2"),
]);

function bunTerminalDiagnostic(output: string, status: number | string): boolean {
  // Bun's framed unhandled exception and final summary establish that Bun
  // ended the run. An explicit exit can leave arbitrary earlier stderr.
  if (status !== 1 || !/\n[ \t]+[1-9]\d* errors?\r?\nRan \d+ tests? across 1 file\. \[\d+(?:\.\d+)?m?s\]\s*$/.test(output)) return false;
  const lines = output.split("\n");
  const lastCase = lines.findLastIndex(line => /^\s*(?:\(pass\)|\(fail\)|\(skip\)|✓|✔|✗|×) /.test(line));
  const diagnostic = lines.findLastIndex(line => line === "# Unhandled error between tests");
  if (diagnostic <= lastCase || !/^-{5,}$/.test(lines[diagnostic + 1] ?? "")) return false;
  const closing = lines.findLastIndex(line => /^-{5,}$/.test(line));
  const body = lines.slice(diagnostic + 2, closing);
  return body.some(line => /^(?:[\w.]*Error|error):/.test(line)) && body.some(line => /^[ \t]+at .+/.test(line));
}
function observedOutputFailures(output: string, file: string, selection: string): TestSite[] {
  const failures: TestSite[] = [];
  const lines = output.split("\n");
  const occurrences = new Map<string, number>();
  let diagnosticStart = 0;
  for (let index = 0; index < lines.length; index++) {
    const match = /^\s*(\(pass\)|\(fail\)|\(skip\)|✓|✔|✗|×) (.+?)(?: \[[\d.]+ms\])?\s*$/.exec(lines[index]!);
    if (!match) continue;
    const [, status, name] = match;
    const diagnostic = lines.slice(diagnosticStart, index).join("\n").trim();
    diagnosticStart = index + 1;
    const occurrence = occurrences.get(name!) ?? 0;
    occurrences.set(name!, occurrence + 1);
    if (status === "(fail)" || status === "✗" || status === "×") {
      // Console statuses describe results. They cannot inventory registrations
      // that the abort prevented from running.
      failures.push({ file, suite: "", name: name!, kind: "test", occurrence, selection, ambiguous: true,
        provenance: diagnostic || undefined });
    }
  }
  return failures;
}
export function observedJUnitFailures(xml: string, file: string, root: string, selection: string): TestSite[] {
  const attrs = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(match => [match[1]!, decodeXML(match[2]!)]));
  const output: TestSite[] = [], counts = new Map<string, number>();
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const testcase = attrs(match[1]!);
    if (!testcase.name || testcase.file !== file || !match[2]) continue;
    const identity = JSON.stringify([testcase.classname ?? "", testcase.name]);
    const occurrence = counts.get(identity) ?? 0; counts.set(identity, occurrence + 1);
    const diagnostic = match[2].match(/<(failure|error)\b([^>]*)>([\s\S]*?)<\/\1>/);
    if (!diagnostic) continue;
    const details = attrs(`<${diagnostic[1]}${diagnostic[2]}>`);
    const body = decodeXML(diagnostic[3]!.replace(/<[^>]*>/g, " ")).trim();
    const frames = body.split("\n").map(line => line.trim()).filter(line => /^(?:[-*] )?at\s/.test(line));
    const signature = [details.type ?? diagnostic[1]!, details.message ?? body, ...frames]
      .map(value => normalizePaths(value, root)).join("\n");
    output.push({ file, suite: testcase.classname ?? "", name: testcase.name, kind: "test", occurrence,
      selection, provenance: signature, ambiguous: true });
  }
  return output;
}
const fileDiagnostics = (run: TestRun) => run.failures.filter(site => site.kind === "error");
const describeSite = (site: TestSite) => singleTestLine(`${site.file}: ${site.suite ? `${site.suite} > ` : ""}${diagnosticName(site)}`);
const emptyRun = (): TestRun => ({ failures: [], passed: [], completed: [], elapsedMs: 0 });
const withoutIncompleteFailures = (run: TestRun) => run.failures.filter(site => !run.incomplete?.[site.file]);
export function mergeFileRetry(first: TestRun, retry: TestRun, options: { preserveCompleteFailures?: boolean } = {}): TestRun {
  // A complete longer run is a fresh inventory of the whole file. Pooling it
  // with the earlier partial inventory can make identical retries conflict.
  const replaced = new Set(retry.completed);
  const retain = (site: TestSite) => !replaced.has(site.file);
  const firstGroups = indexTestOutcomes(first), retryGroups = indexTestOutcomes(retry);
  const retainedFailures = options.preserveCompleteFailures
    ? first.failures.filter(site => replaced.has(site.file) && first.completed.includes(site.file)) : [];
  const retainedFailureRows = new Set(retainedFailures.filter(site => site.kind === "test")
    .map(duplicateRowKey));
  const retainRetryOutcome = (site: TestSite) => !replaced.has(site.file)
    || !retainedFailureRows.has(duplicateRowKey(site));
  const failureKey = (site: TestSite) => {
    if (!site.ambiguous || site.kind !== "test") return completedSiteKey(site);
    const name = testNameKey(site);
    const before = firstGroups.get(name), after = retryGroups.get(name);
    return !before?.skipped.length && !after?.skipped.length && sharedRegistration(before) && sharedRegistration(after)
      ? name : duplicateRowKey(site);
  };
  return {
    failures: mergeObservedSites(withoutIncompleteFailures(first).filter(retain),
      [...retainedFailures, ...withoutIncompleteFailures(retry).filter(retainRetryOutcome)], failureKey),
    passed: mergeObservedSites(first.passed.filter(retain), retry.passed.filter(retainRetryOutcome)),
    skipped: mergeObservedSites((first.skipped ?? []).filter(retain), (retry.skipped ?? []).filter(retainRetryOutcome)),
    completed: [...new Set([...first.completed, ...retry.completed])],
    elapsedMs: first.elapsedMs + retry.elapsedMs,
  };
}

/** Compare complete reports across fresh whole-file observations. An incomplete
 * pair is admissible only as a unit: both sides must have the same concrete
 * abort and identical observed failures in that pair.
 */
export async function confirmFailures(base: TestRun, head: TestRun,
  rerun?: (side: "base" | "head", sites: readonly TestSite[]) => TestRun | Promise<TestRun>) {
  const observedBase = emptyRun(), observedHead = emptyRun();
  const duplicates = new Map<string, ReturnType<typeof compareTests>>();
  const duplicateNames = new Set<string>();
  const duplicateBaseRows = new Set<string>();
  const establishedUnmatched = new Map<string, TestSite>();
  let observations = 0;
  const isDuplicate = (site: TestSite) => site.kind === "test" && (site.ambiguous === true || duplicateNames.has(testNameKey(site)));
  const matchedBase = new Map<TestSite, TestSite>();
  let incompleteMatched: TestSite[] = [], incompleteNew: TestSite[] = [], baseProblems: TestSite[] = [], baseDiagnostics: TestSite[] = [];
  const record = (baseRun: TestRun, headRun: TestRun) => {
    observations++;
    for (const run of [baseRun, headRun]) {
      for (const [name, group] of indexTestOutcomes(run)) {
        if (group.failures.length + group.passed.length + group.skipped.length > 1) duplicateNames.add(name);
      }
    }
    for (const site of baseRun.failures) {
      if (site.kind === "test" && duplicateNames.has(testNameKey(site))) {
        duplicateBaseRows.add(duplicateRowKey(site));
      }
    }
    const pairedFiles = new Set<string>();
    baseDiagnostics = mergeObservedSites(baseDiagnostics, fileDiagnostics(baseRun));
    for (const file of new Set([...baseRun.failures, ...headRun.failures].map(site => site.file))) {
      const before = baseRun.failures.filter(site => site.file === file);
      const after = headRun.failures.filter(site => site.file === file);
      const baseAbort = before.find(isRunnerAbort);
      const headAbort = after.find(isRunnerAbort);
      if (baseAbort || headAbort || (after.length && !headRun.completed.includes(file))) {
        const paired = compareTests({ ...emptyRun(), failures: before }, { ...emptyRun(), failures: after });
        if (baseAbort?.identity && headAbort?.identity && ![...before, ...after].some(site => site.ambiguous)
          && !paired.introduced.length && !paired.absent.length) {
          incompleteMatched = mergeObservedSites(incompleteMatched, after);
        } else {
          incompleteNew = mergeObservedSites(incompleteNew, after);
          if (baseAbort && !headAbort) baseProblems = mergeObservedSites(baseProblems, [baseAbort]);
        }
        continue;
      }
      if (headRun.completed.includes(file) && (baseRun.completed.includes(file) || !base.completed.includes(file))) pairedFiles.add(file);
      if (baseRun.completed.includes(file)) observedBase.failures = mergeObservedSites(observedBase.failures, before, completedSiteKey);
      if (headRun.completed.includes(file)) observedHead.failures = mergeObservedSites(observedHead.failures, after, completedSiteKey);
    }
    // Compare duplicate groups one complete observation at a time. Taking
    // the union of rows across reruns can invent a larger base allowance.
    const casePairs = (run: TestRun): TestRun => {
      const keep = (site: TestSite) => pairedFiles.has(site.file) && isDuplicate(site);
      return { ...run, failures: run.failures.filter(keep), passed: run.passed.filter(keep), skipped: run.skipped?.filter(keep) };
    };
    const paired = compareTests(casePairs(baseRun), casePairs(headRun), (site, baseline) => matchedBase.set(site, baseline));
    for (const site of paired.introduced) {
      if (site.kind === "test") {
        const row = duplicateRowKey(site);
        if (!duplicateBaseRows.has(row) || establishedUnmatched.has(row)) establishedUnmatched.set(row, site);
      }
    }
    const byName = new Map<string, ReturnType<typeof compareTests>>();
    for (const outcome of ["introduced", "preexisting", "fixed", "absent"] as const) {
      for (const site of paired[outcome]) {
        const name = testNameKey(site);
        let result = byName.get(name);
        if (!result) { result = { introduced: [], preexisting: [], fixed: [], absent: [] }; byName.set(name, result); }
        result[outcome].push(site);
      }
    }
    for (const [name, result] of byName) {
      const previous = duplicates.get(name);
      if (!previous) duplicates.set(name, result);
      else {
        const rowSignature = (site: TestSite) => JSON.stringify([duplicateRowKey(site), site.provenance ?? ""]);
        const seen = new Set(previous.introduced.map(rowSignature));
        previous.introduced.push(...result.introduced.filter(site => {
          const key = rowSignature(site);
          const row = duplicateRowKey(site);
          if (seen.has(key) || (duplicateBaseRows.has(row) && !establishedUnmatched.has(row))) return false;
          seen.add(key);
          return true;
        }));
      }
    }
    observedBase.completed = [...new Set([...observedBase.completed, ...baseRun.completed])];
    observedBase.passed = mergeObservedSites(observedBase.passed, baseRun.passed);
    observedBase.skipped = mergeObservedSites(observedBase.skipped ?? [], baseRun.skipped ?? []);
    observedHead.passed = mergeObservedSites(observedHead.passed, headRun.passed);
    observedHead.skipped = mergeObservedSites(observedHead.skipped ?? [], headRun.skipped ?? []);
    observedHead.completed = [...new Set([...observedHead.completed, ...headRun.completed])];
    if (observations > 1) {
      // Confirmation observations may report the same unique case as both a
      // pass and failure over time. Keep its failure evidence once; do not
      // reinterpret that temporal change as a duplicate registration.
      for (const run of [observedBase, observedHead]) {
        const failedRegistrations = new Set(run.failures.filter(site => site.kind === "test")
          .map(duplicateRowKey));
        run.passed = run.passed.filter(site => !failedRegistrations.has(duplicateRowKey(site)));
        run.skipped = (run.skipped ?? []).filter(site => !failedRegistrations.has(duplicateRowKey(site)));
      }
    }
  };
  const classify = () => {
    const unique = (run: TestRun): TestRun => {
      const keep = (site: TestSite) => !isDuplicate(site);
      return { ...run, failures: run.failures.filter(keep), passed: run.passed.filter(keep), skipped: run.skipped?.filter(keep) };
    };
    const result = compareTests(unique(observedBase), unique(observedHead), (site, baseline) => matchedBase.set(site, baseline));
    for (const duplicate of duplicates.values()) {
      result.introduced.push(...duplicate.introduced);
      result.preexisting.push(...duplicate.preexisting);
      result.fixed.push(...duplicate.fixed);
      result.absent.push(...duplicate.absent);
    }
    // A later same-named registration must not erase an unmatched failure
    // already observed before the identity became ambiguous.
    for (const site of establishedUnmatched.values()) {
      if (duplicateNames.has(testNameKey(site))
        && !result.introduced.some(other => occurrenceKey(other) === occurrenceKey(site))) result.introduced.push(site);
    }
    result.introduced.push(...incompleteNew);
    result.preexisting.push(...incompleteMatched);
    return { ...result, baseProblems, baseDiagnostics, matchedBase };
  };

  record(base, head);
  for (const site of classify().introduced) {
    if (site.kind === "test") establishedUnmatched.set(duplicateRowKey(site), site);
  }
  const originalHead = new Set(head.failures.map(completedSiteKey));
  const cleanConfirmations = new Map<string, number>();
  const repeatedHead = new Set<string>();
  const passedCleanly = (run: TestRun, site: TestSite, sameRevision = false) => run.completed.includes(site.file)
    && !run.failures.some(failure => failure.file === site.file)
    && run.passed.some(passed => !passed.ambiguous && occurrenceKey(passed) === occurrenceKey(site)
      && (!sameRevision || passed.registration === site.registration));
  const confirmedDiagnostics = new Set<string>();
  for (let round = 0; rerun && round < FLAKY_RERUNS; round++) {
    const first = classify();
    const incompleteFiles = new Set(incompleteNew.map(site => site.file));
    const sites = first.introduced.filter(site => base.completed.includes(site.file) && !incompleteFiles.has(site.file)
      && (site.kind === "test" ? !site.ambiguous && !isDuplicate(site)
        : site.name.startsWith("<between-tests error> ") && !confirmedDiagnostics.has(site.file)));
    if (!sites.length || baseProblems.length) break;

    const sides = await Promise.allSettled([Promise.resolve().then(() => rerun("base", sites)),
      Promise.resolve().then(() => rerun("head", sites))]);
    const sample = (side: PromiseSettledResult<TestRun>) => side.status === "fulfilled" ? side.value
      : side.reason instanceof BudgetExhausted ? side.reason.partial ?? emptyRun() : emptyRun();
    const baseRetry = sample(sides[0]!), headRetry = sample(sides[1]!);
    record(baseRetry, headRetry);
    for (const site of headRetry.failures) {
      if (site.kind === "test" && !headRetry.completed.includes(site.file)) continue;
      const identity = completedSiteKey(site);
      if (originalHead.has(identity)) repeatedHead.add(identity);
    }
    for (const original of head.failures) {
      if (original.kind !== "test" || original.ambiguous) continue;
      const identity = occurrenceKey(original);
      if (passedCleanly(baseRetry, original) && passedCleanly(headRetry, original, true)) {
        cleanConfirmations.set(identity, (cleanConfirmations.get(identity) ?? 0) + 1);
      }
    }
    const rejected = sides.filter((side): side is PromiseRejectedResult => side.status === "rejected");
    if (rejected.length) {
      const result = classify();
      const known = result.introduced.filter(site => !originalHead.has(completedSiteKey(site))
        || repeatedHead.has(completedSiteKey(site)) || !base.completed.includes(site.file)
        || (site.kind === "error" && (!site.name.startsWith("<between-tests error> ") || confirmedDiagnostics.has(site.file))));
      for (const site of establishedUnmatched.values()) {
        if (isDuplicate(site) && !known.some(other => duplicateRowKey(other)
          === duplicateRowKey(site))) known.push(site);
      }
      const causes = rejected.map(side => side.reason instanceof Error ? side.reason.message : String(side.reason));
      if (result.baseProblems.length || known.length || rejected.some(side => !(side.reason instanceof BudgetExhausted))) {
        throw new Error([...causes, ...result.baseProblems.map(site => `baseline: ${describeSite(site)}`),
          ...known.map(site => `NEW ${describeSite(site)}`)].join("\n"));
      }
      throw rejected[0]!.reason;
    }
    for (const site of sites) confirmedDiagnostics.add(site.file);
  }
  const result = classify();
  const cleared = (site: TestSite) => site.kind === "test" && !site.ambiguous && !isDuplicate(site)
    && cleanConfirmations.get(occurrenceKey(site)) === FLAKY_RERUNS;
  return { ...result, flaky: result.introduced.filter(cleared), introduced: result.introduced.filter(site => !cleared(site)) };
}

type TestOutcomes = { failures: TestSite[]; passed: TestSite[]; skipped: TestSite[] };

function indexTestOutcomes(run: Pick<TestRun, "failures" | "passed" | "skipped">) {
  const groups = new Map<string, TestOutcomes>();
  for (const outcome of ["failures", "passed", "skipped"] as const) {
    for (const site of run[outcome] ?? []) {
      if (site.kind !== "test") continue;
      const name = testNameKey(site);
      let group = groups.get(name);
      if (!group) { group = { failures: [], passed: [], skipped: [] }; groups.set(name, group); }
      group[outcome].push(site);
    }
  }
  return groups;
}

const registeredSites = (group: TestOutcomes) => [...group.failures, ...group.passed, ...group.skipped];

function sharedRegistration(group: TestOutcomes | undefined): boolean {
  return group !== undefined && oneSourceLine(registeredSites(group));
}

function oneSourceLine(sites: TestSite[]) {
  const line = sites[0]?.sourceLine;
  return !!line && sites.every(site => site.sourceLine === line);
}

function registrationsByFingerprint(sites: TestSite[]) {
  const groups = new Map<string, TestSite[]>();
  for (const site of sites) {
    const fingerprint = site.registrationFingerprint;
    if (!fingerprint) return undefined;
    const group = groups.get(fingerprint);
    if (group) group.push(site);
    else groups.set(fingerprint, [site]);
  }
  return groups;
}

function duplicateRegistrationKeys(baseSites: TestSite[], headSites: TestSite[]) {
  const keys = new Map<TestSite, string>();
  const before = registrationsByFingerprint(baseSites), after = registrationsByFingerprint(headSites);
  if (!before || !after || before.size !== after.size
    || [...before].some(([fingerprint, rows]) => rows.length !== after.get(fingerprint)?.length)) return keys;
  for (const [fingerprint, baseRows] of before) {
    const headRows = after.get(fingerprint)!;
    const rows = [...baseRows, ...headRows];
    if (baseRows.length === 1) {
      const old = baseRows[0]!, next = headRows[0]!;
      // When the ordinal changes, the same callback can come from editing
      // both registrations in place. Require the same executed callsite.
      if ((old.occurrence ?? 0) === (next.occurrence ?? 0) || (old.registrationSource && old.sourceLine
        && old.registrationSource === next.registrationSource && old.sourceLine === next.sourceLine)) {
        for (const site of rows) keys.set(site, JSON.stringify(["call", fingerprint]));
      }
    } else if (oneSourceLine(baseRows) && oneSourceLine(headRows)) {
      // Parameterized rows share a callsite. Keep row order within the
      // unchanged registration, as recorded by the complete JUnit inventory.
      const ordinals = (sites: TestSite[]) => sites.map(site => site.occurrence ?? 0).sort();
      if (JSON.stringify(ordinals(baseRows)) === JSON.stringify(ordinals(headRows))) {
        for (const site of rows) keys.set(site, JSON.stringify(["row", fingerprint, site.occurrence ?? 0]));
      }
    } else {
      // A shared fingerprint across callsites needs evidence from the source
      // actually run. An ordinal cannot tell those callsites apart.
      for (const site of rows) if (site.registrationIdentity) keys.set(site, site.registrationIdentity);
    }
  }
  return keys;
}

/** Complete reports consume failures by name and, for namesakes, registration. */
export function compareTests(base: TestRun, head: TestRun, onMatch?: (head: TestSite, base: TestSite) => void) {
  const completeBase = new Set(base.completed), completeHead = new Set(head.completed);
  const completePair = (site: TestSite) => completeBase.has(site.file) && completeHead.has(site.file);
  const before = indexTestOutcomes(base), after = indexTestOutcomes(head);
  const registrationKeys = new Map<string, Map<TestSite, string> | null>();
  const identity = (site: TestSite) => {
    if (site.kind !== "test" || !completePair(site)) return comparableSite(site) ? comparisonKey(site) : undefined;
    const name = testNameKey(site);
    const baseGroup = before.get(name), headGroup = after.get(name);
    if (!baseGroup || !headGroup) return name;
    let keys = registrationKeys.get(name);
    if (keys === undefined) {
      const baseSites = registeredSites(baseGroup), headSites = registeredSites(headGroup);
      keys = baseSites.length === 1 && headSites.length === 1
        && !baseGroup.skipped.length && !headGroup.skipped.length && !baseSites[0]!.ambiguous && !headSites[0]!.ambiguous
        ? null : duplicateRegistrationKeys(baseSites, headSites);
      registrationKeys.set(name, keys);
    }
    if (keys === null) return name;
    const registration = keys.get(site);
    return registration === undefined ? undefined : JSON.stringify([name, registration]);
  };
  const remaining = new Map<string, TestSite[]>();
  for (const site of [...base.failures].reverse()) {
    const id = identity(site);
    if (id === undefined) continue;
    const sites = remaining.get(id);
    if (sites) sites.push(site);
    else remaining.set(id, [site]);
  }
  const matched = new Map<TestSite, number>();
  const introduced: TestSite[] = [], preexisting: TestSite[] = [];
  for (const site of head.failures) {
    const id = identity(site);
    const baseline = id === undefined ? undefined : remaining.get(id)?.pop();
    if (baseline) {
      preexisting.push(site);
      matched.set(baseline, (matched.get(baseline) ?? 0) + 1);
      onMatch?.(site, baseline);
    }
    else introduced.push(site);
  }
  const passes = new Map<string, number>();
  for (const site of head.passed) {
    const id = identity(site);
    if (id !== undefined) passes.set(id, (passes.get(id) ?? 0) + 1);
  }
  const fixed: TestSite[] = [], absent: TestSite[] = [];
  for (const site of base.failures) {
    const id = identity(site);
    if (id === undefined) continue;
    const count = matched.get(site) ?? 0;
    if (count) { matched.set(site, count - 1); continue; }
    const passed = passes.get(id) ?? 0;
    const sameSelection = site.kind !== "error" || (head.selections?.[site.file] ?? "full") === (site.selection ?? "full");
    if (site.kind === "error" && head.completed.includes(site.file) && !sameSelection) continue;
    if (passed || (site.kind === "error" && head.completed.includes(site.file))) {
      fixed.push(site);
      passes.set(id, passed - 1);
    }
    else absent.push(site);
  }
  return { introduced, preexisting, fixed, absent };
}

/** Bun's JUnit format retains describe ancestry and handles multiline/escaped names.
 * Validate totals; a truncated report must never certify a baseline.
 */
export function parseReport(xml: string, output: string, file: string, root: string, filtered: boolean | string = false,
  sourceOrDiff?: string | SourceDiff): Omit<TestRun, "elapsedMs" | "completed"> & { cleanupFailure?: string } {
  const sourceDiff = typeof sourceOrDiff === "function" ? sourceOrDiff : undefined;
  const sourceOverride = typeof sourceOrDiff === "string" ? sourceOrDiff : undefined;
  const selection = typeof filtered === "string" ? filtered : filtered ? "filtered" : "full";
  const failures: TestSite[] = [], passed: TestSite[] = [], skippedSites: TestSite[] = [];
  const sourcePath = path.resolve(root, file);
  const source = sourceOverride ?? (existsSync(sourcePath) ? readFileSync(sourcePath, "utf8") : undefined);
  const sourceLines = source?.split(/\r?\n/) ?? [];
  let cleanupFailure: string | undefined;
  let tests = 0, namedFailures = 0, skipped = 0;
  let totals: Record<string, string> | undefined;
  const testcaseOccurrences = new Map<string, number>();
  let testcase: { attributes: Record<string, string>; outcome?: string; diagnostic?: Record<string, string>; body: string } | undefined;
  const ancestors: string[] = [];
  const suiteNames: string[] = [];
  const parser = new SaxesParser();
  parser.on("doctype", () => { throw new Error("unexpected JUnit doctype"); });
  parser.on("opentag", ({ name, attributes }) => {
    const parent = ancestors.at(-1);
    if (name === "testsuites" && parent === undefined) totals = attributes;
    else if (name === "testsuite" && (parent === "testsuites" || parent === "testsuite")) { /* Bun nests describe suites. */ }
    else if (name === "properties" && parent === "testsuite") { /* Bun adds environment metadata in hosted JUnit reports. */ }
    else if (name === "property" && parent === "properties") { /* Property values do not affect assertion identity or totals. */ }
    else if (name === "testcase" && (parent === "testsuite" || parent === "testsuites")) testcase = { attributes, body: "" };
    else if (testcase && parent === "testcase" && ["failure", "error", "skipped"].includes(name) && !testcase.outcome) {
      testcase.outcome = name;
      if (name !== "skipped") testcase.diagnostic = attributes;
    } else throw new Error(`unexpected JUnit element: ${name}`);
    ancestors.push(name);
    suiteNames.push(name === "testsuite" ? String(attributes.name ?? "") : "");
  });
  const text = (value: string) => {
    if (testcase && (ancestors.at(-1) === "failure" || ancestors.at(-1) === "error")) testcase.body += value;
    else if (value.trim()) throw new Error("unexpected JUnit text");
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", ({ name }) => {
    ancestors.pop(); suiteNames.pop();
    if (name !== "testcase" || !testcase) return;
    const { attributes: attrs, outcome, diagnostic, body } = testcase;
    testcase = undefined;
    if (attrs.name === undefined || attrs.file !== file) throw new Error("JUnit testcase has an invalid identity");
    tests++;
    const suitePath = ancestors.flatMap((name, index) => name === "testsuite"
      ? [suiteNames[index] ?? ""] : []).filter(Boolean);
    const identity = JSON.stringify([suitePath, attrs.name]);
    const occurrence = testcaseOccurrences.get(identity) ?? 0;
    testcaseOccurrences.set(identity, occurrence + 1);
    const line = attrs.line && /^\d+$/.test(attrs.line) ? Number(attrs.line) : 0;
    const registration = line > 0 && sourceLines[line - 1] !== undefined ? digest(sourceLines[line - 1]!.trim()) : undefined;
    const site: TestSite = { file, suite: attrs.classname ?? "", suitePath, name: attrs.name, kind: "test", occurrence,
      registration, sourceLine: line || undefined, ...(filtered ? { selection } : {}) };
    if (diagnostic) {
      const message = diagnostic.message ?? body;
      if (!message.trim()) throw new Error("unidentified JUnit failure");
      cleanupFailure ??= ownedTestCleanupRefusal(`${message}\n${body}`);
      const type = diagnostic.type ?? outcome!;
      const signature = [type, message, body].map(value => normalizePaths(value, root));
      if (attrs.name === "(unnamed)" && attrs.line === undefined) {
        failures.push({ file, suite: site.suite, name: `<hook error> ${diagnostic.type ? `${type}: ` : ""}${signature[1]}`, kind: "error",
          selection, provenance: signature.join("\n") });
      } else failures.push({ ...site, provenance: JSON.stringify(signature) });
      namedFailures++;
    } else if (outcome === "skipped") { skipped++; skippedSites.push(site); }
    else passed.push(site);
  });
  parser.write(xml).close();
  // Complete reports establish multiplicity. Keep the ambiguous registration
  // marker for incomplete reports and named-case flake confirmations.
  const duplicates = [...indexTestOutcomes({ failures, passed, skipped: skippedSites }).values()]
    .map(registeredSites).filter(sites => sites.length > 1);
  const lines = new Set(duplicates.flat().flatMap(site => site.sourceLine ? [site.sourceLine] : []));
  const evidence = source === undefined || !lines.size ? undefined : registrationFingerprints(root, sourcePath, source, lines);
  const sourceDigest = source === undefined || !evidence?.size ? undefined : digest(source);
  for (const sites of duplicates) {
    for (const site of sites) {
      site.ambiguous = true;
      const parsed = site.sourceLine && evidence?.get(site.sourceLine);
      if (parsed) {
        site.registrationFingerprint = parsed;
        site.registrationSource = sourceDigest;
      }
    }
    for (const [fingerprint, rows] of registrationsByFingerprint(sites) ?? []) {
      if (rows.length === 1) {
        rows[0]!.registrationIdentity = JSON.stringify(["call", fingerprint]);
      } else if (!oneSourceLine(rows) && sourceDigest) {
        // Identical calls can be distinguished by their locations only when
        // both reports ran the same source. Repeated rows on one line still
        // have no individual identity that can follow them across a reorder.
        const counts = new Map<number, number>();
        for (const { sourceLine } of rows) {
          if (sourceLine) counts.set(sourceLine, (counts.get(sourceLine) ?? 0) + 1);
        }
        for (const site of rows) {
          if (site.sourceLine && counts.get(site.sourceLine) === 1) {
            site.registrationIdentity = JSON.stringify(["source", fingerprint, sourceDigest, site.sourceLine]);
          }
        }
      }
    }
  }
  if (!totals || !/^\d+$/.test(totals.tests ?? "") || !/^\d+$/.test(totals.failures ?? "")
    || tests !== Number(totals.tests) || namedFailures !== Number(totals.failures)
    || (totals.skipped !== undefined && skipped !== Number(totals.skipped))
    || (!tests && !filtered)) throw new Error("JUnit totals incomplete or no tests executed");
  // Bun omits out-of-test exceptions from JUnit. Keep these visible as named
  // file-level diagnostics instead of losing them beside an existing assertion.
  let errors = 0;
  const headers = [...output.matchAll(/^# Unhandled error between tests[ \t]*$/gm)];
  for (const [index, header] of headers.entries()) {
    const start = header.index! + header[0].length;
    const end = headers[index + 1]?.index ?? output.length;
    const block = output.slice(start, end);
    const separators = [...block.matchAll(/^[-]{5,}[ \t]*$/gm)];
    // Exception text may itself contain Bun's divider line. The actual closing
    // boundary is the final divider in this diagnostic block; a missing one
    // leaves the report ambiguous and cannot certify a base match.
    if (separators.length < 2) throw new Error("ambiguous between-tests diagnostic boundary");
    const body = block.slice(separators[0]!.index! + separators[0]![0].length, separators.at(-1)!.index).replace(/^\r?\n|\r?\n$/g, "");
    // Bun prints a source excerpt before the exception. The exception starts
    // at its type and message and includes everything through its last frame.
    const diagnostic = /^(?:[\w.]*Error|error):[^\n]*/m.exec(body);
    if (!diagnostic) throw new Error("unidentified error between tests");
    cleanupFailure ??= ownedTestCleanupRefusal(body.slice(diagnostic.index));
    errors++;
    const provenance = normalizePaths(body.slice(diagnostic.index), root);
    const comparison = withoutBunAnnotation(provenance);
    const comparisonProvenance = sourceDiff
      ? betweenTestsProvenance(comparison, body.slice(0, diagnostic.index), root, sourceDiff)
      : comparison;
    failures.push({ file, suite: "", name: `<between-tests error> ${normalizePaths(diagnostic[0], root)}`, kind: "error",
      selection, provenance, comparisonProvenance });
  }
  const reportedErrors = Number([...output.matchAll(/^[ \t]*(\d+) errors?[ \t]*$/gm)].at(-1)?.[1] ?? 0);
  if (errors !== reportedErrors) throw new Error("incomplete between-tests error diagnostics");
  return { failures, passed, skipped: skippedSites, cleanupFailure };
}

function command(command: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = FILE_BUDGET_MS, deadlineMessage?: string): string {
  const result = spawnSync(command[0]!, command.slice(1), { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024 });
  if (deadlineMessage && result.error && "code" in result.error && result.error.code === "ETIMEDOUT") throw new BudgetExhausted(deadlineMessage);
  if (result.error || result.status !== 0) throw new Error(`${command[0]} ${command[1]} failed (${result.status ?? result.signal}): ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

/** The preload and service can report the same surviving tree. Keep one
 * ownership failure for that exact identity set; other hook errors still block.
 */
export function appendOwnershipFailure(failures: TestSite[], file: string, diagnostic: string, selection = "full"): void {
  const runnerPrefix = "owned runner: surviving owned processes: ";
  const hookPrefix = "<hook error> owned test scope children survived teardown: ";
  const identities = (value: string) => value.split(", ").sort().join(", ");
  const members = identities(diagnostic.slice(runnerPrefix.length));
  const duplicate = failures.findIndex(site => site.file === file && site.kind === "error"
    && site.name.startsWith(hookPrefix) && identities(site.name.slice(hookPrefix.length)) === members);
  if (duplicate >= 0) failures.splice(duplicate, 1);
  failures.push({ file, suite: "", name: `<ownership error> ${diagnostic}`, kind: "error", selection });
}

/** Bun arguments that run only the named cases of one file. */
export function testNameFilter(sites: readonly TestSite[]): string[] {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Bun filters the outer-to-inner describe names joined by spaces. Its JUnit
  // classname records the same ancestry in reverse, separated by " > ".
  const names = sites.flatMap(site => {
    const parts = site.suite ? site.suite.split(" > ") : [];
    // JUnit uses the same delimiter for reverse ancestry and literal suite
    // text. Enumerate possible boundaries, reversing groups while preserving
    // the text and order inside each group.
    const forms: string[] = [];
    for (let mask = 0; mask < 2 ** Math.max(0, parts.length - 1); mask++) {
      const groups: string[] = [];
      let group = parts[0] ?? "";
      for (let index = 1; index < parts.length; index++) {
        if (mask & (1 << (index - 1))) { groups.push(group); group = parts[index]!; }
        else group += ` > ${parts[index]}`;
      }
      if (group) groups.push(group);
      forms.push([...groups.reverse(), site.name].join(" "));
    }
    return [...new Set(forms.map(escape))];
  });
  return [`--test-name-pattern=^(?:${names.join("|")})$`, "--pass-with-no-tests"];
}

interface TestBudgets { fileMs: number; runMs: number }
interface FileRunOptions {
  sourceDiff: SourceDiff;
  now: () => number;
  budgets: TestBudgets;
  comparisonDeadline: number;
  log: (line: string) => void;
  slots: TestRunnerSlots;
  runnerCap: number;
  confirmationDeadline?: number;
  retryDeadline?: number;
  allowIncomplete?: boolean;
  workers: number;
  reserveFileBudget?: boolean;
  onFile?: (run: TestRun, observation: { headCheckpoint: boolean; receipt: boolean; fullFileBudget: boolean }) => void;
  rootForFile?: (file: string) => string | Promise<string>;
  afterFile?: (file: string, root: string) => void;
}
export function confirmedFileCleanup(input: { platform: string; exitCode: number; survivors?: string; taskPeak?: string | null;
  output: string; cloudCleanup: boolean; receipt?: string; token: string }): boolean {
  if (input.platform !== "linux" || input.exitCode !== 0 || input.survivors) return false;
  if (input.cloudCleanup) return input.receipt === input.token;
  return !!input.taskPeak && !input.output.includes("portable cleanup")
    && !input.output.includes("no reachable systemd user manager");
}
const fileRunnerPath = (env: NodeJS.ProcessEnv) => `${path.dirname(process.execPath)}${path.delimiter}${env.PATH ?? ""}`;
/** Head, baseline and confirmation runs all build the child environment here. */
export function comparisonFileEnvironment(root: string, inherited: NodeJS.ProcessEnv, file: string) {
  const env = isolatedEnvironment(root, inherited);
  const binary = env.LLV_GATE_INJECTION_CODEX;
  delete env.LLV_GATE_INJECTION_CODEX;
  if (binary && injectionTestPin([file])) env.LLV_CODEX_BINARY = binary;
  return env;
}

async function runFiles(root: string, files: readonly string[], sandbox: string, inherited: NodeJS.ProcessEnv, label: string, options: FileRunOptions): Promise<TestRun> {
  const started = performance.now(), failures: TestSite[] = [], passed: TestSite[] = [], completed: string[] = [];
  const { now, budgets } = options;
  const deadline = Math.min(now() + budgets.runMs, options.comparisonDeadline, options.confirmationDeadline ?? Infinity, options.retryDeadline ?? Infinity);
  const budgetLabel = deadline === options.comparisonDeadline ? "comparison" : options.confirmationDeadline === undefined ? "phase" : "flaky rerun";
  const results: TestRun[] = new Array(files.length);
  const runFile = async (index: number, reservedSlots: number) => {
    const file = files[index]!;
    if (options.retryDeadline !== undefined && deadline - now() < budgets.fileMs + SUPERVISOR_MARGIN_MS) {
      throw new BudgetExhausted(`${label}: remaining ${budgetLabel} budget cannot fit the longer retry for ${singleTestLine(file)} and its cleanup`);
    }
    const workingRoot = await options.rootForFile?.(file) ?? root;
    const fileStarted = performance.now();
    const failures: TestSite[] = [], passed: TestSite[] = [], skipped: TestSite[] = [], completed: string[] = [];
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) throw new BudgetExhausted(`${label}: test run exceeded its ${budgetLabel} budget; ${results.filter(run => run?.completed.length).length} of ${files.length} files completed`);
    if ((options.reserveFileBudget || options.retryDeadline !== undefined) && remaining < budgets.fileMs + SUPERVISOR_MARGIN_MS) {
      throw new BudgetExhausted(`${label}: remaining run budget cannot fit a full file and its cleanup; ${results.filter(run => run?.completed.length).length} of ${files.length} pending files completed`);
    }
    const privateRoot = recordGateSandbox(mkdtempSync(path.join(sandbox, "test-")));
    const env = comparisonFileEnvironment(privateRoot, inherited, file);
    env[DESCENDANT_TEST_SLOTS_ENV] = String(reservedSlots - 1);
    env[DESCENDANT_TEST_ROOT_ENV] = privateRoot;
    // HOME is private before this Bun process starts. The preload verifies it
    // against os.homedir(); binding it avoids a second owned service with an
    // independent deadline. Windows still needs its USERPROFILE re-entry.
    if (process.platform === "linux") env.LLV_TEST_STARTUP_HOME = env.HOME;
    // The outer heavy gate retains its shared machine admission. Synthetic
    // stage tickets created inside a test belong only to that test's sandbox.
    env.LLV_GATE_LOCK_DIR = path.resolve(privateRoot, "cpu-gate");
    mkdirSync(env.LLV_GATE_LOCK_DIR, { recursive: true });
    env.PATH = fileRunnerPath(env);
    env.NO_COLOR = "1"; env.FORCE_COLOR = "0";
    const report = path.join(privateRoot, "junit.xml");
    const stdoutLog = path.join(privateRoot, "stdout.log"), stderrLog = path.join(privateRoot, "stderr.log");
    const runnerLog = path.join(privateRoot, "runner.log");
    const cleanupReceipt = path.join(privateRoot, "owned-cleanup.complete"), cleanupToken = randomUUID();
    env.LLV_OWNED_RUN_COMPLETION_RECEIPT = cleanupReceipt;
    env.LLV_OWNED_RUN_COMPLETION_TOKEN = cleanupToken;
    const runnerFd = openSync(runnerLog, "w");
    let result: Bun.Subprocess;
    let exitCode: number;
    let cleanupConfirmed = false;
    let cleanupReceiptConfirmed = false;
    let taskPeak: string | null = null;
    let survivors: string | undefined;
    let incomplete: string | undefined;
    let cleanupFailure: string | undefined;
    const fileMs = Math.min(budgets.fileMs, remaining);
    try {
      // The outer clock starts before systemd starts the inner service. Give
      // that service time to enforce its own deadline and drain its cgroup.
      // Both clocks still exclude independently observed CPU queue waits.
      result = Bun.spawn({ cmd: [process.execPath, path.join(import.meta.dir, "owned-runner.ts"), "--budget", String(fileMs + SUPERVISOR_MARGIN_MS), process.execPath, path.join(import.meta.dir, "owned-runner.ts"), "--capture-command", stdoutLog, stderrLog, ...(process.platform === "linux" ? [] : ["--portable"]), process.execPath, "test", `./${file}`, "--timeout=60000", "--reporter=junit", `--reporter-outfile=${report}`],
        cwd: workingRoot, env: { ...env, LLV_OWNED_RUN_TIMEOUT_MS: String(fileMs) }, stdio: ["ignore", runnerFd, runnerFd],
      });
      exitCode = await result.exited;
    } finally { closeSync(runnerFd); }
    // The owned runner ends the service cgroup. A group number after the root
    // exits is neither a bound handle nor proof against PID reuse.
    let output = "", stdout = "", runner = "";
    try {
      runner = readFileSync(runnerLog, "utf8");
      output = existsSync(stderrLog) ? readFileSync(stderrLog, "utf8") : "";
      stdout = existsSync(stdoutLog) ? normalizePaths(readFileSync(stdoutLog, "utf8"), workingRoot) : "";
      const lines = runner.split("\n");
      const survivorPrefix = "owned runner: surviving owned processes: ";
      const members = new Set<string>();
      for (const recordFile of [`${stderrLog}.survivors`, `${stderrLog}.entry-survivors`]) {
        if (!existsSync(recordFile)) continue;
        const record = JSON.parse(readFileSync(recordFile, "utf8"));
        if (record.token !== cleanupToken || typeof record.diagnostic !== "string"
          || !record.diagnostic.startsWith(survivorPrefix)) {
          throw new Error("invalid owned runner survivor record");
        }
        for (const member of record.diagnostic.slice(survivorPrefix.length).split(", ")) members.add(member);
      }
      survivors = members.size ? survivorPrefix + [...members].sort().join(", ")
        : lines.find(line => line.startsWith("owned runner: surviving owned processes"));
      const task = gateTaskDiagnostics(runner);
      taskPeak = task.peak;
      cleanupFailure = survivors ?? ownedTestCleanupRefusal(runner);
      if (cleanupFailure) throw new Error(cleanupFailure);
      if (exitCode !== 0 && task.failure) throw new Error(task.failure);
      const xml = existsSync(report) ? readFileSync(report, "utf8") : undefined;
      const status = result.signalCode ?? exitCode;
      const receipt = existsSync(cleanupReceipt) ? readFileSync(cleanupReceipt, "utf8") : undefined;
      cleanupReceiptConfirmed = receipt === cleanupToken;
      let parsed: ReturnType<typeof parseReport> | undefined;
      let reportProblem = xml === undefined ? "missing JUnit report" : "";
      if (xml !== undefined) {
        try { parsed = parseReport(xml, output, file, workingRoot, false, workingRoot === root ? options.sourceDiff : undefined); }
        catch (error) { reportProblem = error instanceof Error ? error.message : String(error); }
      }
      cleanupFailure = parsed ? parsed.cleanupFailure : ownedTestCleanupRefusal(output);
      if (cleanupFailure) throw new Error(cleanupFailure);
      const ambiguous = parsed?.failures.find(site => site.ambiguous);
      if (ambiguous) options.log(singleTestLine(`touched-tests: ${label}: ${file}: duplicate JUnit testcase identity: ${ambiguous.name}; comparing registrations`));
      if (parsed && !result.signalCode && [0, 1].includes(exitCode) && (exitCode === 0) === (parsed.failures.length === 0)) {
        if (options.retryDeadline !== undefined && receipt !== cleanupToken) {
          cleanupFailure = "owned runner: missing cleanup receipt for whole-file retry";
          throw new Error(cleanupFailure);
        }
        cleanupConfirmed = confirmedFileCleanup({ platform: process.platform, exitCode, survivors, taskPeak: task.peak, output: runner,
          cloudCleanup: env.LLV_GATE_CHECKPOINT_CLEANUP === "cloud-owned-runner",
          receipt, token: cleanupToken });
        failures.push(...parsed.failures); passed.push(...parsed.passed); skipped.push(...(parsed.skipped ?? [])); completed.push(file);
      } else {
        const observed = parsed?.failures ?? mergeObservedSites(observedOutputFailures(output, file, "full"),
          xml === undefined ? [] : observedJUnitFailures(xml, file, workingRoot, "full"));
        failures.push(...observed);
        const ownedDeadline = status === 124 && lines.some(line => [
          "owned runner: deadline expired", "owned runner: execution guard expired",
        ].includes(line));
        if (ownedDeadline && (!options.allowIncomplete || fileMs < budgets.fileMs)) {
          const refusal = survivors ?? lines.find(line => decisiveRefusal(line.trim()));
          if (refusal) throw new Error(`runner did not finish (124); ${refusal.trim()}`);
          if (options.allowIncomplete) failures.length = 0;
          else {
            const assertion = output.split("\n").find(line => decisiveRefusal(line.trim()));
            if (assertion) failures.push({ file, suite: "", kind: "error",
              name: `${RUNNER_ERROR}runner did not finish (124); ${assertion.trim()}` });
          }
          results[index] = { failures, passed, skipped, completed, elapsedMs: 0 };
          throw new BudgetExhausted(`${label}: ${singleTestLine(file)}: runner did not finish (124); ${budgetLabel} budget exhausted (runner deadline expired)`);
        }
        const reason = reportProblem || "runner exit disagrees with its report";
        const concrete = !survivors && bunTerminalDiagnostic(output, status);
        // Independent terminal diagnostics and malformed reports still go
        // through the strict comparison. A missing report with no terminal
        // cause can be retried, even if the child exited with zero.
        const noTerminalDetail = output.split("\n").every(line =>
          !line.trim() || /^bun test v/.test(line) || line.trim() === `${file}:` || line.trim() === `./${file}:`
          || (env.GITHUB_ACTIONS === "true" && line === `::group::${file}:`));
        const partialStatus = /^\s*(?:\(pass\)|\(fail\)|\(skip\)|✓|✔|✗|×) .+/m.test(output);
        const missingSummary = xml === undefined && !concrete && [0, 1].includes(exitCode)
          && !result.signalCode && (noTerminalDetail || observed.length > 0 || partialStatus);
        if (options.allowIncomplete && (status === 124 || missingSummary)) {
          // Native systemd-run waits through the stop job. After a deadline
          // the admitted unit may have disappeared before it can write a
          // receipt. The outer execution guard has no such cleanup proof.
          const stoppedNativeUnit = ownedDeadline && lines.includes("owned runner: deadline expired")
            && !lines.includes("owned runner: execution guard expired") && !!task.peak;
          if (receipt !== cleanupToken && !stoppedNativeUnit) {
            cleanupFailure = "owned runner: missing cleanup receipt for incomplete file";
            throw new Error(cleanupFailure);
          }
          incomplete = `runner did not finish (${status}): ${reason}`;
        } else {
          const evidence = normalizePaths(output, workingRoot);
          const ownerEvidence = normalizePaths(runner, workingRoot);
          failures.push({ file, suite: "", kind: "error",
            name: `${RUNNER_ERROR}runner did not finish (${status}): ${reason}${concrete ? "" : " (cause unavailable)"}${ownerEvidence ? `\n${ownerEvidence}` : ""}${evidence ? `\n${evidence}` : ""}${stdout ? `\nstdout:\n${stdout}` : ""}`,
            identity: concrete && observed.every(site => !site.ambiguous)
              ? JSON.stringify([runnerAbortIdentity(evidence, status, ownerEvidence), reason, stdout, !parsed && xml !== undefined ? digest(xml) : null]) : undefined });
        }
      }
    } catch (error) {
      if (error instanceof BudgetExhausted) throw error;
      const cause = error instanceof Error ? error.message : String(error);
      if (cleanupFailure) {
        options.log(singleTestLine(`touched-tests: ${label}: ${file}: ${cleanupFailure}`));
        // The refusal carries PIDs only. Name what they were, while the log
        // of the run that owned them still exists.
        const named = new Set(normalizePaths(`${runner}\n${output}`, workingRoot).split("\n").filter(line => line.startsWith(OWNED_PROCESS_REPORT)));
        for (const line of [...named].slice(0, 20)) options.log(singleTestLine(`touched-tests: ${label}: ${file}: ${line}`));
        throw new Error(`${label}: ${singleTestLine(file)}: owned cleanup refused\nNEW ${singleTestLine(file)}: <ownership error> ${singleTestLine(cleanupFailure)}`);
      }
      failures.push({ file, suite: "", kind: "error", name: `${RUNNER_ERROR}runner did not finish (${result.signalCode ?? exitCode}): ${normalizePaths(cause, workingRoot)}`
        + `\n${normalizePaths(runner + output, workingRoot)}${stdout ? `\nstdout:\n${stdout}` : ""}` });
    } finally { releaseGateSandbox(privateRoot); }
    options.afterFile?.(file, workingRoot);
    const elapsedMs = performance.now() - fileStarted;
    const hint = label === "head" && elapsedMs > budgets.fileMs / 2
      ? `; over half the ${budgets.fileMs / 1000} s file budget; split it` : "";
    results[index] = { failures, passed, skipped, completed, elapsedMs: 0, ...(incomplete ? { incomplete: { [file]: incomplete } } : {}) };
    options.onFile?.(results[index]!, {
      headCheckpoint: cleanupConfirmed, receipt: cleanupReceiptConfirmed, fullFileBudget: fileMs === budgets.fileMs,
    });
    options.log(singleTestLine(`touched-tests: ${label} file ${file}: ${elapsedMs.toFixed(0)}ms wall; ${failures.length} failures; ${completed.length ? "complete" : "incomplete"}${incomplete ? `; ${incomplete}` : ""}${hint}${taskPeak ? `; ${taskPeak}` : ""}`));
  };
  const parallelism = comparisonFileWorkers(files, options.workers, sharesPortableRunner(), options.runnerCap);
  const nestedSlots = nestedReservation(options.runnerCap);
  const nestedWorkers = nestedWorkerLimit(options.runnerCap);
  const ordinary: number[] = [], nested: number[] = [];
  files.forEach((file, index) => (nestedComparisonFile(file) ? nested : ordinary).push(index));
  let nextOrdinary = 0, nextNested = 0, nestedRunning = 0;
  if (files.length) options.log(`touched-tests: ${label} selected ${files.length} files with ${parallelism} file workers`);
  const workers = await Promise.allSettled(Array.from({ length: parallelism }, async () => {
    for (;;) {
      const ordinaryIndex = ordinary[nextOrdinary];
      const nestedIndex = nestedRunning < nestedWorkers ? nested[nextNested] : undefined;
      if (ordinaryIndex === undefined && nestedIndex === undefined) return;
      const useNested = nestedIndex !== undefined && (ordinaryIndex === undefined || nestedIndex < ordinaryIndex);
      const index = useNested ? nested[nextNested++]! : ordinary[nextOrdinary++]!;
      if (useNested) nestedRunning++;
      const reservedSlots = useNested ? nestedSlots : 1;
      const release = await options.slots.acquire(reservedSlots);
      try { await runFile(index, reservedSlots); }
      finally {
        if (useNested) nestedRunning--;
        release();
      }
    }
  }));
  // All owned runners have settled. Preserve completed evidence when the
  // shared deadline stopped a sibling so confirmation can judge it against
  // the paired side before choosing a verdict.
  const diagnostics = results.flatMap(run => run?.failures.filter(site => site.kind === "error"
    && site.name !== `${RUNNER_ERROR}runner did not finish (124)`) ?? []);
  const rejected = workers.filter((worker): worker is PromiseRejectedResult => worker.status === "rejected");
  if (rejected.some(worker => worker.reason instanceof BudgetExhausted)) {
    for (const [index, file] of files.entries()) {
      const run = results[index];
      if (run?.completed.length || run?.failures.some(site => site.kind === "error" && !run.incomplete?.[file])) continue;
      options.log(`touched-tests: unjudged ${label} file ${singleTestLine(file)}; budget exhausted before a complete sample`);
    }
  }
  if (rejected.length && rejected.every(worker => worker.reason instanceof BudgetExhausted)) {
    const partial: TestRun = { failures: results.flatMap(run => run?.failures ?? []),
      passed: results.flatMap(run => run?.passed ?? []), skipped: results.flatMap(run => run?.skipped ?? []), completed: results.flatMap(run => run?.completed ?? []),
      incomplete: Object.assign({}, ...results.map(run => run?.incomplete)),
      elapsedMs: performance.now() - started };
    const deadline = rejected[0]!.reason as BudgetExhausted;
    deadline.partial = partial;
    throw deadline;
  }
  assertWorkersSucceeded(workers, diagnostics.map(site => `${label}: ${describeSite(site)}`));
  const skipped = results.flatMap(run => run.skipped ?? []);
  for (const run of results) { failures.push(...run.failures); passed.push(...run.passed); completed.push(...run.completed); }
  return { failures, passed, skipped, completed, elapsedMs: performance.now() - started, incomplete: Object.assign({}, ...results.map(run => run.incomplete)) };
}

function dependencyGraph(root: string) {
  const manifestFile = path.join(root, "package.json");
  const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : {};
  const inputs = ["package.json", "bun.lock", ...Object.values(manifest.patchedDependencies ?? {}) as string[]].sort();
  const fingerprint = inputs.map(file => {
    if (typeof file !== "string" || path.isAbsolute(file) || path.relative(root, path.resolve(root, file)).startsWith("..")) throw new Error("dependency patch must be a repository-relative file");
    const target = path.join(root, file);
    return [file, existsSync(target) ? digest(readFileSync(target)) : "missing"];
  });
  // Local/workspace installs can contain links back into the candidate tree.
  // Install these graphs in the baseline rather than borrowing those links.
  const dependencies = [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies];
  const local = (value: unknown) => typeof value === "string" && /^(?:(?:file|link|workspace):|\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/]|~[\\/])/.test(value);
  const lockfile = path.join(root, "bun.lock");
  const lock = existsSync(lockfile) ? readFileSync(lockfile, "utf8") : "";
  // Bun records directory resolutions as name@file:path, including bare
  // relative paths and resolutions reached through overrides or dependencies.
  // Read tuple identities without requiring the newer Bun.JSONC API.
  const resolutions = [...lock.matchAll(/"(?:[^"\\]|\\.)+"\s*:\s*\[\s*("(?:[^"\\]|\\.)*")/g)].map(match => JSON.parse(match[1]!));
  const localResolution = resolutions.some(value => /@(?:file|link|workspace):/.test(value));
  const shareable = !manifest.workspaces && !localResolution && !dependencies.some(group => Object.values(group ?? {}).some(local));
  return { fingerprint, shareable };
}

interface BaselineRecord { run: TestRun; signature: string; confirmed: boolean }
function isBaselineRecord(value: unknown): value is BaselineRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as BaselineRecord, run = record.run;
  const sites = (value: unknown): value is TestSite[] => Array.isArray(value) && value.every(site =>
    site && typeof site.file === "string" && typeof site.suite === "string" && typeof site.name === "string" && site.kind === "test"
    && (site.occurrence === undefined || Number.isSafeInteger(site.occurrence) && site.occurrence >= 0));
  return typeof record.confirmed === "boolean" && typeof record.signature === "string" && !!run
    && sites(run.failures) && run.failures.every(site => typeof site.provenance === "string" && site.provenance.length > 0)
    && sites(run.passed) && sites(run.skipped) && Array.isArray(run.completed) && run.completed.every(file => typeof file === "string")
    && typeof run.elapsedMs === "number" && Number.isFinite(run.elapsedMs);
}

/** Only a complete, nonempty passing file with confirmed owned cleanup can
 * become a checkpoint. Diagnostics, timeouts and confirmation samples stay fresh. */
function isGreenHeadFile(value: unknown): value is TestRun {
  if (!value || typeof value !== "object") return false;
  const run = value as TestRun;
  return Array.isArray(run.failures) && run.failures.length === 0
    && Array.isArray(run.completed) && run.completed.length === 1 && typeof run.completed[0] === "string"
    && Array.isArray(run.passed) && run.passed.length > 0 && run.passed.every(site => site && site.kind === "test"
      && site.file === run.completed[0] && typeof site.suite === "string" && typeof site.name === "string"
      && (site.occurrence === undefined || Number.isSafeInteger(site.occurrence) && site.occurrence >= 0))
    && typeof run.elapsedMs === "number" && Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0;
}

/** The comparator preserves caller variables beyond the publication wrapper's
 * allowlist. Bind those values with the baseline environment identity, plus
 * identity/privacy/network values that a direct comparator call still passes. */
function headEnvironmentKey(env: NodeJS.ProcessEnv): string {
  const consumed = /^(?:GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)|LLV_PRIVACY_[A-Z0-9_]+|(?:HTTPS?|NO|ALL)_PROXY|(?:https?|no|all)_proxy|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS)$/;
  return fingerprint([environmentFingerprint(env), checkInputEnvironment(env), env.XDG_STATE_HOME ?? null, env.XDG_RUNTIME_DIR ?? null, Object.entries(env)
    .filter(([name, value]) => value !== undefined && consumed.test(name)).sort(([a], [b]) => a.localeCompare(b))]);
}

/** Every file gets its own roots. Fold inherited paths proven to come from
 * the gate allocator, including when the caller declared one as an input. */
function headCheckpointEnvironment(root: string, sandbox: string, inherited: NodeJS.ProcessEnv) {
  const temporary = path.dirname(sandbox);
  const outer = path.dirname(temporary);
  const owned = /^delegatus-local-gate-[a-zA-Z0-9]{6}$/.test(path.basename(outer))
    && inherited.TMPDIR === temporary && temporary === path.join(outer, "tmpdir")
    && inherited.XDG_STATE_HOME === path.join(outer, "xdg_state_home")
    && inherited.XDG_RUNTIME_DIR === path.join(outer, "xdg_runtime_dir")
    && hasActiveGateSandbox(outer, inherited.LLV_GATE_SANDBOX_RECORD);
  const env = { ...inherited };
  // The Linux owned runner's check-worker-entry.py always issues these
  // two identities anew before executing a file.
  delete env.LLV_CHECK_ENTRY_PID;
  delete env.LLV_CHECK_ENTRY_SUPERVISOR;
  if (owned) {
    for (const name of ISOLATED_DIRECTORY_KEYS) {
      if (env[name] === path.join(outer, name.toLowerCase())) delete env[name];
    }
    if (env.CLAUDE_CODE_TMPDIR === temporary) delete env.CLAUDE_CODE_TMPDIR;
  }
  const parent = owned ? path.dirname(outer) : temporary;
  try {
    const stat = statSync(parent);
    const physical = realpathSync(parent);
    if (owned && (!lstatSync(temporary).isDirectory() || statSync(temporary).dev !== stat.dev
      || realpathSync(temporary) !== path.join(physical, path.basename(outer), "tmpdir"))) return;
    // Linked worktrees can share receipts, HEAD, branch and Git configuration.
    // The checked-out directory is still an input to the test process.
    const source = statSync(root);
    const key = fingerprint([[root, realpathSync(root), source.dev, source.ino],
      [owned, parent, physical, stat.dev, stat.ino], headEnvironmentKey(env)]);
    return { env, key };
  } catch { return undefined; }
}

/** Probe from the worker's fresh runtime directory and fingerprint the actual
 * local bus, manager connection and cleanup tools. */
function serviceCleanupIdentity(root: string, isolated: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== "linux") return;
  if (isolated.LLV_GATE_CHECKPOINT_CLEANUP === "cloud-owned-runner") {
    return fingerprint(["cloud-owned-runner", Bun.version, process.platform, process.arch,
      fileFingerprint(process.execPath), isolated.LLV_GATE_EXECUTION ?? null]);
  }
  const PATH = fileRunnerPath(isolated);
  const env: NodeJS.ProcessEnv = { ...isolated, PATH };
  const search = { PATH, cwd: root };
  const systemctl = Bun.which("systemctl", search), runner = Bun.which("systemd-run", search), busctl = Bun.which("busctl", search);
  const python = Bun.which("python3", search) ?? "/usr/bin/python3";
  const address = env.DBUS_SESSION_BUS_ADDRESS;
  const socket = /^unix:path=(\/[\w./-]+)(?:,guid=[a-f0-9]{32})?$/.exec(address ?? "")?.[1];
  if (!systemctl || !runner || !busctl || !socket) return;
  try {
    const runtime = env.XDG_RUNTIME_DIR!;
    if (lstatSync(path.join(runtime, "systemd"), { throwIfNoEntry: false })) return;
    const socketIdentity = () => {
      const stat = statSync(socket);
      return stat.isSocket() ? fingerprint([realpathSync(socket), stat.dev, stat.ino, stat.ctimeMs]) : undefined;
    };
    const endpoint = socketIdentity();
    if (!endpoint || spawnSync(systemctl, ["--user", "show-environment"], { cwd: root, env, stdio: "ignore", timeout: 5_000 }).status !== 0) return;
    const busCall = (...method: string[]) => {
      const result = spawnSync(busctl, [`--address=${address}`, "--auto-start=no", "call", "org.freedesktop.DBus",
        "/org/freedesktop/DBus", "org.freedesktop.DBus", ...method], { cwd: root, env, encoding: "utf8", timeout: 5_000 });
      return result.status === 0 ? result.stdout.trim() : "";
    };
    const bus = busCall("GetId"), manager = busCall("GetNameOwner", "s", "org.freedesktop.systemd1");
    if (!/^s "[a-f0-9]{32}"$/.test(bus) || !/^s ":\d+\.\d+"$/.test(manager) || socketIdentity() !== endpoint) return;
    const tools = [systemctl, runner, busctl, python].map(file => [file, fileFingerprint(file)]);
    if (tools.some(([, digest]) => digest === "missing")) return;
    return fingerprint([address, endpoint, bus, manager, tools]);
  } catch { return; }
}

/** Every lane of the repository records its green head files here, one record
 * per file. A push of the pipeline engine family alone records about seventy,
 * and a busy machine completes several hundred files an hour, so the default
 * 256 records were gone within the hour while a record stays valid for a day:
 * the retry of an unchanged tree then ran every file again. Hold about a day of
 * records for all lanes together. Each writer trims the shared directory to
 * its own limit, so the larger store takes effect once every active lane's
 * checkout carries this change. */
const HEAD_FILE_LIMITS = { entries: 8192, bytes: 256 * 1024 * 1024 };
export const headFileCache = (root: string) => new GateCache<TestRun>(cacheDirectory(root, "head-files"), isGreenHeadFile, 24 * 60 * 60_000, HEAD_FILE_LIMITS);

export async function touchedTests(root: string, baseRef: string, selected: readonly string[], options: {
  env?: NodeJS.ProcessEnv; log?: (line: string) => void; budgets?: TestBudgets; requireComplete?: boolean;
} = {}) {
  const started = performance.now();
  const request = options.env ?? process.env;
  const runnerCap = effectiveTestRunnerCap(request);
  if (!runnerCap) throw new Error("the owning test file has no reserved descendant test runner slots");
  const slots = new TestRunnerSlots(runnerCap);
  const sandbox = recordGateSandbox(mkdtempSync(path.join(gateTemporaryRoot(), "delegatus-test-comparison-")));
  const log = options.log ?? console.log;
  const budget = cpuWaitBudget(options.env ?? process.env);
  const inherited = budget.env;
  const now = () => performance.now() - budget.elapsed();
  const comparisonStart = now();
  const logTiming = () => {
    const wall = performance.now() - started, wait = budget.elapsed();
    log(`touched-tests: timing ${wall.toFixed(0)}ms wall; ${wait.toFixed(0)}ms CPU admission; ${Math.max(0, wall - wait).toFixed(0)}ms execution`);
  };
  const env = isolatedEnvironment(sandbox, inherited);
  const git = (...args: string[]) => command(["git", ...args], root, env);
  let verifyHeadReuse: (() => void) | undefined;
  let releaseDescendants: (() => void) | undefined;
  try {
    releaseDescendants = claimDescendantTestSlots(request);
    const base = git("rev-parse", "--verify", `${baseRef}^{commit}`).trim();
    const headCommit = git("rev-parse", "--verify", "HEAD^{commit}").trim();
    log(`touched-tests: base commit ${base}`);
    log(`touched-tests: reviewed head commit ${headCommit} (head sample runs the working tree)`);
    log(`touched-tests: test runner cap: ${runnerCap} (set ${TEST_RUNNER_CAP_ENV} to 1–4)`);
    const files = [...new Set(selected.map(file => path.relative(root, path.resolve(root, file))))].sort();
    if (!files.length) throw new Error("refusing an empty test list");
    for (const file of files) if (file.startsWith("../") || path.isAbsolute(file) || !/\.test\.[cm]?[jt]sx?$/.test(file) || file.includes(".browser.test.") || !statSync(path.join(root, file)).isFile()) throw new Error(`missing or invalid test path: ${file}`);
    const { headUntil, comparisonDeadline } = comparisonDeadlines(comparisonStart, files.length);
    const budgets = options.budgets ?? { fileMs: FILE_BUDGET_MS, runMs: comparisonPhaseBudgetMs(files.length) };
    // All head samples run the working tree, including retries. Only read
    // diffs for files named by between-tests frames and retain just the hunks.
    const hunks = new Map<string, string>();
    const sourceDiff = (file: string) => {
      if (!hunks.has(file)) {
        const diff = git("--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
          "--no-color", "--ignore-space-at-eol", "--unified=0", "--inter-hunk-context=0", base, "--", file);
        hunks.set(file, diff.match(/^@@ .*? @@/gm)?.join("\n") ?? "");
      }
      return hunks.get(file)!;
    };
    const runOptions = { sourceDiff, now, budgets, comparisonDeadline, log, slots, runnerCap, workers: Math.min(runnerCap, BASELINE_FILE_WORKERS) };
    const baseWorkers = stageComparison(request) ? 1 : BASELINE_FILE_WORKERS;
    // Let each side of a pair use at least one slot when the cap permits overlap.
    const pairedOptions = { ...runOptions, workers: Math.max(1, Math.min(runnerCap - 1, BASELINE_FILE_WORKERS)) };
    // A single file already gets whole-step reuse after passing; partial
    // checkpoints cannot help it, so avoid another input traversal there.
    const cleanupIdentity = files.length > 1 ? serviceCleanupIdentity(root, env) : undefined;
    const checkpointEnvironment = cleanupIdentity ? headCheckpointEnvironment(root, sandbox, inherited) : undefined;
    const inputs = checkpointEnvironment ? gateInputSnapshot(root, base,
      [{ name: "touched tests", command: ["bun", "scripts/local-gate-tests.ts", "--base", base, ...files] }],
      checkpointEnvironment.env, { reuseFileDigests: true }) : undefined;
    const initial = inputs?.snapshot();
    const headCache = initial ? headFileCache(root) : undefined;
    // A green file already ran to completion under its individual limit.
    // The aggregate execution allowance only controls how far this attempt gets.
    const headKey = (file: string) => fingerprint([6, initial?.key, checkpointEnvironment?.key, cleanupIdentity, files, budgets.fileMs, runnerCap, file]);
    const reused: TestRun[] = [], pending: string[] = [];
    for (const file of files) {
      const cached = headCache?.read(headKey(file));
      if (cached?.completed[0] === file) {
        reused.push(cached);
        log(`touched-tests: reused complete green head file ${singleTestLine(file)}; identical source, selection, toolchain and environment`);
      } else pending.push(file);
    }
    let inputsChanged = false;
    const sameHeadInputs = () => !inputsChanged && (serviceCleanupIdentity(root, env) === cleanupIdentity
      && headCheckpointEnvironment(root, sandbox, inherited)?.key === checkpointEnvironment?.key
      && inputs?.snapshot()?.key === initial?.key);
    if (reused.length) verifyHeadReuse = () => {
      if (!sameHeadInputs()) throw new Error("head checkpoint inputs changed during this run; fresh checks required");
    };
    const sourceInputs = initial?.components["working inputs"] ?? workingInputsFingerprint(root);
    const sourceDependencies = initial?.components.dependencies ?? installedFingerprint(root);
    const verifySourceInputs = () => {
      if (git("rev-parse", "HEAD").trim() !== headCommit || workingInputsFingerprint(root) !== sourceInputs
        || installedFingerprint(root) !== sourceDependencies) {
        throw new Error("head inputs changed during sampling; comparison refused");
      }
    };
    const workers = comparisonFileWorkers(files, runnerCap, sharesPortableRunner());
    // A hook deadline can kill the comparator before its finally runs. Seal
    // a green file after its runner and sandbox have been cleaned, with the
    // same inputs verified on both sides of that file's execution.
    // A checkpointable head can yield between files. Starting one at the end
    // of the run with a clipped deadline can turn run exhaustion into a file
    // timeout and interrupt its nested runner during cleanup.
    const reserveFileBudget = !!headCache && budgets.runMs > budgets.fileMs + SUPERVISOR_MARGIN_MS;
    let freshHead: TestRun;
    let headDeadline: BudgetExhausted | undefined;
    try {
      freshHead = await runFiles(root, pending, sandbox, inherited, "head", { ...runOptions, comparisonDeadline: headUntil,
        workers, reserveFileBudget, allowIncomplete: true,
        onFile: headCache ? (run, cleanup) => {
          if (!cleanup.headCheckpoint || !isGreenHeadFile(run)) return;
          if (sameHeadInputs()) headCache.write(headKey(run.completed[0]!), run);
          else inputsChanged = true;
        } : undefined });
    } catch (error) {
      if (!(error instanceof BudgetExhausted) || !error.partial
        || (!error.partial.failures.length && !Object.keys(error.partial.incomplete ?? {}).length)) throw error;
      // Completed failures still need base evidence. Judge what we can within
      // the comparison budget and keep the interrupted selection retryable.
      freshHead = error.partial;
      headDeadline = error;
    }
    let head: TestRun = { ...freshHead, passed: [...reused.flatMap(run => run.passed), ...freshHead.passed],
      completed: [...reused.flatMap(run => run.completed), ...freshHead.completed], elapsedMs: freshHead.elapsedMs };
    log(`touched-tests: head ${head.elapsedMs.toFixed(0)}ms`);
    if (!head.failures.length && !Object.keys(head.incomplete ?? {}).length) {
      logTiming();
      log("touched-tests: green head; no baseline checkout or sample needed");
      return compareTests(emptyRun(), head);
    }
    verifySourceInputs();
    const baseFiles = new Set(git("ls-tree", "-r", "--name-only", "-z", base, "--", ...files).split("\0"));
    const failingFiles = files.filter(file => head.incomplete?.[file] || head.failures.some(site => site.file === file));
    // A cut-off console report can supply a refusal and cannot certify a
    // match. Keep baseline capacity for siblings that produced usable evidence.
    const oldFiles = failingFiles.filter(file => baseFiles.has(file) && (!headDeadline || head.incomplete?.[file] || head.completed.includes(file)
      || head.failures.some(site => site.file === file && isRunnerAbort(site) && !!site.identity)));
    const graph = dependencyGraph(root);
    const remote = oldFiles.length ? git("config", "--get", "remote.origin.url").trim() : "";
    const baselineStarted = performance.now();
    let baselineSample = 0;
    let baselineDependenciesShared = false;
    const prepareBaseline = (confirmationDeadline = Infinity, file = "sample") => {
      const setupStarted = performance.now();
      // Every file observation gets its own checkout. A test can mutate
      // tracked configuration or create untracked inputs, so sharing a base
      // tree between samples would let an earlier sample certify a later one.
      const target = path.join(sandbox, `baseline-sample-${++baselineSample}-${digest(file).slice(0, 8)}`, "baseline");
      mkdirSync(path.dirname(target), { recursive: true });
      const deadline = Math.min(comparisonDeadline, confirmationDeadline);
      const exhausted = `baseline: ${confirmationDeadline < comparisonDeadline ? "flaky rerun" : "comparison"} budget exhausted during setup`;
      const execute = (args: string[], cwd = root) => {
        const remaining = Math.floor(deadline - now());
        if (remaining <= 0) throw new BudgetExhausted(exhausted);
        return command(args, cwd, env, Math.min(budgets.fileMs, remaining), remaining < budgets.fileMs ? exhausted : undefined);
      };
      // A detached clone retains Git metadata without changing the pushing
      // repository's worktrees/refs. Both initial and retry samples use it.
      execute(["git", "clone", "--quiet", "--shared", "--no-checkout", "--", root, target]);
      // The workflow pins the merge base before cloning, so this check proves
      // the shared clone received its object before we add the sample ref.
      execute(["git", "cat-file", "-e", `${base}^{commit}`], target);
      execute(["git", "update-ref", "refs/heads/pipeline-test-base", base], target);
      execute(["git", "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", base], target);
      execute(["git", "config", "remote.origin.url", remote], target);
      const baseGraph = dependencyGraph(target);
      const sameGraph = graph.shareable && baseGraph.shareable && JSON.stringify(baseGraph.fingerprint) === JSON.stringify(graph.fingerprint);
      const sharedDependencies = sameGraph && !!installed && existsSync(path.join(root, "node_modules"));
      baselineDependenciesShared ||= sharedDependencies;
      if (sharedDependencies) symlinkSync(path.join(root, "node_modules"), path.join(target, "node_modules"), "dir");
      else if (existsSync(path.join(target, "bun.lock"))) execute([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], target);
      // Gate fixture files on the base can import or start that revision's
      // comparator. Only versions that honor the inherited slots may start.
      const baseComparator = path.join(target, "scripts/local-gate-tests.ts");
      if (/^scripts\/local-gate(?:-tests\.|\.checkpoints\.)/.test(file.split(path.sep).join("/")) && existsSync(baseComparator)) {
        const configuredCap = String(testRunnerCap(env[TEST_RUNNER_CAP_ENV]));
        let protocol: string;
        try { protocol = execute([process.execPath, baseComparator, "--probe-runner-cap", configuredCap], target).trim(); }
        catch (error) {
          if (error instanceof BudgetExhausted) throw error;
          protocol = "";
        }
        if (protocol !== `${TEST_RUNNER_PROTOCOL} ${configuredCap}`) {
          throw new Error(`baseline: ${singleTestLine(file)}: base comparator lacks descendant test runner slots; validate this fixture directly`);
        }
      }
      log(`touched-tests: baseline setup ${(performance.now() - setupStarted).toFixed(0)}ms (${sharedDependencies ? "shared dependencies" : "separate dependencies"})`);
      return target;
    };
    // Every sample runs the same whole file selection on both revisions.
    // Cache only complete assertion samples. Error/ownership evidence is never
    // reusable. Two independent, matching fresh observations certify failures;
    // a candidate alone cannot grant a baseline allowance. Confirmation below
    // always runs fresh, including when this initial sample was reused.
    const cache = new GateCache<BaselineRecord>(cacheDirectory(root, "baselines"), isBaselineRecord, 24 * 60 * 60_000);
    const toolRoot = path.resolve(import.meta.dir, "..");
    let tools: Array<[string, string]> = [], installed: string | undefined;
    try {
      if (oldFiles.length) {
        tools = gateToolFiles(toolRoot).map(file => [file, fileFingerprint(path.join(toolRoot, file))]);
        installed = sourceDependencies;
      }
    } catch { log("touched-tests: baseline reuse disabled: tool inputs could not be fingerprinted"); }
    // The sample has been read: its checkout goes now, so a comparison holds
    // one per running base worker however many files and rounds it samples.
    const finishBaselineSample = (_file: string, target: string) => {
      if (baselineDependenciesShared && (!installed || installedFingerprint(root) !== installed)) {
        throw new Error("baseline dependency tree changed during a sample; comparison refused");
      }
      try { rmSync(path.dirname(target), { recursive: true, force: true }); }
      catch { /* a sealed directory goes with the comparison's sandbox */ }
    };
    const environment = environmentFingerprint(inherited);
    const context = [9, base, remote, Bun.version, process.platform, process.arch, fileFingerprint(process.execPath), graph.fingerprint, installed, tools, environment, budgets.fileMs, runnerCap];
    const cacheKey = (file: string) => fingerprint([context, file]);
    const cached = new Map<string, TestRun>();
    // Local links can observe a changing directory outside the immutable base.
    if (graph.shareable && installed) for (const file of oldFiles) {
      const record = cache.read(cacheKey(file));
      if (record?.confirmed && record.run.completed.length === 1 && record.run.completed[0] === file
        && [...record.run.failures, ...record.run.passed, ...(record.run.skipped ?? [])].every(site => site.file === file)) {
        cached.set(file, record.run);
        log(`touched-tests: reused baseline for ${singleTestLine(file)} at ${base.slice(0, 12)}; matching base, whole file, comparator and toolchain, skipped`);
      }
    }
    const freshFiles = oldFiles.filter(file => !cached.has(file));
    const recordBaseline = (run: TestRun, observation: { receipt: boolean; fullFileBudget: boolean }) => {
      if (!observation.receipt || !observation.fullFileBudget || !graph.shareable || !installed || run.completed.length !== 1
        || [...run.failures, ...run.passed, ...(run.skipped ?? [])].some(site => site.kind !== "test")) return;
      try {
        // Shared dependencies were checked immediately before this callback.
        if ((!baselineDependenciesShared && installedFingerprint(root) !== installed)
          || environmentFingerprint(inherited) !== environment
          || fingerprint(gateToolFiles(toolRoot).map(file => [file, fileFingerprint(path.join(toolRoot, file))])) !== fingerprint(tools)) return;
      } catch { return; }
      const key = cacheKey(run.completed[0]!);
      const inventory = (sites: readonly TestSite[]) => sites.map(duplicateRowKey).sort();
      const signature = fingerprint([inventory(run.failures), inventory(run.passed), inventory(run.skipped ?? []), run.completed]);
      const previous = cache.read(key);
      cache.write(key, { run, signature, confirmed: previous?.signature === signature });
    };
    let fresh = emptyRun();
    let baselineDeadline: BudgetExhausted | undefined;
    try {
      if (freshFiles.length) fresh = await runFiles(root, freshFiles, sandbox, inherited, "baseline", {
        ...runOptions, workers: Math.min(runOptions.workers, baseWorkers), allowIncomplete: true, rootForFile: file => prepareBaseline(Infinity, file),
        afterFile: finishBaselineSample, onFile: recordBaseline,
      });
    } catch (error) {
      if (!(error instanceof BudgetExhausted)) throw error;
      baselineDeadline = error;
      fresh = error.partial ?? emptyRun();
    }
    const samples = [fresh, ...cached.values()];
    let baseline: TestRun = { ...fresh, failures: samples.flatMap(run => run.failures), passed: samples.flatMap(run => run.passed),
      skipped: samples.flatMap(run => run.skipped ?? []), completed: samples.flatMap(run => run.completed) };
    log(`touched-tests: baseline run ${(performance.now() - baselineStarted).toFixed(0)}ms (tests ${baseline.elapsedMs.toFixed(0)}ms; ${oldFiles.length} failing file(s))`);
    log(`touched-tests: ${files.filter(file => !baseFiles.has(file)).length} new file(s), judged on head alone`);
    const abortedFiles = new Set([...head.failures, ...baseline.failures].filter(isRunnerAbort).map(site => site.file));
    const repeatFiles = files.filter(file => !abortedFiles.has(file) && (head.incomplete?.[file] || baseline.incomplete?.[file]));
    let retryCutoff: BudgetExhausted | undefined;
    const warned: string[] = [];
    if (repeatFiles.length) {
      verifySourceInputs();
      // Both sides share one retry phase and the original comparison ceiling.
      // Each worker must have room for the larger allowance and owned cleanup.
      const retryDeadline = now() + budgets.runMs;
      const retryOptions = { ...pairedOptions, budgets: { ...budgets, fileMs: budgets.fileMs * 2 }, retryDeadline, allowIncomplete: true };
      const repeatBase = repeatFiles.filter(file => baseFiles.has(file));
      for (const file of repeatBase) cache.remove(cacheKey(file));
      const sides = await Promise.allSettled([
        runFiles(root, repeatFiles, sandbox, inherited, "head file retry", retryOptions),
        runFiles(root, repeatBase, sandbox, inherited, "baseline file retry", { ...retryOptions, workers: Math.min(retryOptions.workers, baseWorkers),
          rootForFile: file => prepareBaseline(retryDeadline, file), afterFile: finishBaselineSample }),
      ]);
      const read = (side: PromiseSettledResult<TestRun>) => {
        if (side.status === "fulfilled") return side.value;
        if (!(side.reason instanceof BudgetExhausted)) return emptyRun();
        retryCutoff ??= side.reason;
        return side.reason.partial ?? emptyRun();
      };
      const retriedHead = read(sides[0]!), retriedBase = read(sides[1]!);
      const hardRefusals = sides.flatMap(side => side.status === "rejected" && !(side.reason instanceof BudgetExhausted)
        ? [side.reason instanceof Error ? side.reason.message : String(side.reason)] : []);
      if (hardRefusals.length) throw new Error(hardRefusals.join("\n"));
      for (const file of repeatFiles) {
        const headIncomplete = retriedHead.incomplete?.[file], baseIncomplete = retriedBase.incomplete?.[file];
        if ((headIncomplete || baseIncomplete) && (headIncomplete || retriedHead.completed.includes(file))
          && (!baseFiles.has(file) || baseIncomplete || retriedBase.completed.includes(file))) warned.push(file);
      }
      head = mergeFileRetry(head, retriedHead, { preserveCompleteFailures: true });
      baseline = mergeFileRetry(baseline, retriedBase);
      // A completed head assertion needs a baseline verdict. Preserve hard
      // runner/diagnostic evidence and assertions in independently judged files.
      const unjudged = new Set(repeatBase.filter(file => !baseline.completed.includes(file)
        && !baseline.failures.some(site => site.file === file)));
      head.failures = head.failures.filter(site => site.kind === "error" || !unjudged.has(site.file));
    }
    const confirmationStart = now();
    const confirmationMs = confirmationBudgetMs(files.length, Math.floor(comparisonDeadline - confirmationStart));
    const deadline = confirmationStart + confirmationMs;
    let reruns = 0;
    // Old head failures whose baseline was cut short still need evidence.
    // New files and files with a completed sample or an observed refusal can
    // be judged now, independently of the worker that ran out of time.
    const baselineObserved = new Set([...baseline.completed, ...baseline.failures.map(site => site.file)]);
    const headToCompare = baselineDeadline ? { ...head, failures: head.failures.filter(site =>
      !baseFiles.has(site.file) || baselineObserved.has(site.file) || site.kind === "error") } : head;
    const cutoff = headDeadline ?? baselineDeadline ?? retryCutoff;
    const comparison = await confirmFailures(baseline, headToCompare, cutoff ? undefined : async (side, sites) => {
      const retryFiles = [...new Set(sites.map(site => site.file))];
      if (side === "head") { verifySourceInputs(); reruns++; }
      // A cached sample can seed the comparison. A file with fresh conflicting
      // observations must earn its reuse again.
      for (const file of retryFiles) cache.remove(cacheKey(file));
      try {
        return await runFiles(root, retryFiles, sandbox, inherited,
          `${side} rerun`, { ...pairedOptions, confirmationDeadline: deadline,
            ...(side === "base" ? { workers: Math.min(pairedOptions.workers, baseWorkers), rootForFile: file => prepareBaseline(deadline, file), afterFile: finishBaselineSample } : {}) });
      } finally { if (side === "head") verifySourceInputs(); }
    });
    verifySourceInputs();
    if (reruns) log(`touched-tests: paired whole-file confirmation ${reruns} round${reruns === 1 ? "" : "s"} (maximum ${FLAKY_RERUNS}; shared budget ${confirmationMs}ms)`);
    for (const [label, sites] of [["NEW", comparison.introduced], ["PRE-EXISTING", comparison.preexisting], ["FLAKY", comparison.flaky], ["FIXED", comparison.fixed], ["REMOVED/SKIPPED", comparison.absent]] as const) {
      for (const site of sites) {
        const evidence = label === "PRE-EXISTING" ? " (base: FAIL; head: FAIL; non-blocking note)" : "";
        log(`${label} ${describeSite(site)}${label === "PRE-EXISTING" && site.kind === "error" ? " (the base run of this file is broken the same way)" : ""}${evidence}`);
        const baseAssertion = label === "PRE-EXISTING" && site.kind === "test"
          ? comparison.matchedBase.get(site) : undefined;
        if (baseAssertion?.provenance) log(singleTestLine(`  Base diagnostic ${site.file}: ${baseAssertion.provenance}`));
        if (site.provenance) log(singleTestLine(`  Diagnostic ${site.file}: ${site.provenance}`));
        if (site.kind === "error") {
          const match = label === "PRE-EXISTING" ? comparison.baseDiagnostics.find(other => key(other) === key(site))
            : label === "NEW" && site.name.startsWith(RUNNER_ERROR)
              ? comparison.baseDiagnostics.find(other => other.file === site.file && other.name.startsWith(RUNNER_ERROR)) : undefined;
          if (match) log(`  Base diagnostic ${describeSite(match)}`);
        }
      }
    }
    logTiming();
    for (const file of warned) log(`touched-tests: warning: ${singleTestLine(file).slice(0, 512)} remained incomplete after the longer whole-file retry; any unjudged tests were omitted`);
    if (warned.length) log(`touched-tests: warning: ${warned.length} file${warned.length === 1 ? "" : "s"} still incomplete after whole-file retry`);
    if (comparison.baseProblems.length) {
      throw new Error(comparison.baseProblems.map(site => `baseline: ${singleTestLine(site.file)}: incomplete runner has no matching incomplete head evidence: ${singleTestLine(diagnosticName(site))}`).join("\n"));
    }
    if (cutoff && !comparison.introduced.length) throw cutoff;
    if (options.requireComplete && !comparison.introduced.length) {
      const missingHead = files.filter(file => !head.completed.includes(file));
      const missingBase = oldFiles.filter(file => !baseline.completed.includes(file));
      if (missingHead.length || missingBase.length) {
        const missing = [...missingHead.map(file => `head: ${file}`), ...missingBase.map(file => `base: ${file}`)];
        throw new Error(`Incomplete test coverage: ${missing.map(singleTestLine).join(", ")}`);
      }
    }
    log(`touched-tests: ${comparison.introduced.length} new failures, ${comparison.preexisting.length} pre-existing failures, ${comparison.fixed.length} fixed, ${comparison.absent.length} removed/skipped, ${comparison.flaky.length} flaky`);
    return comparison;
  } finally {
    budget.close();
    try { verifyHeadReuse?.(); } finally {
      try { releaseGateSandbox(sandbox); } finally { releaseDescendants?.(); }
    }
  }
}

if (import.meta.main && process.argv.length === 4 && process.argv[2] === "--probe-runner-cap") {
  const expected = testRunnerCap(process.argv[3]);
  if (expected !== testRunnerCap(process.env[TEST_RUNNER_CAP_ENV])) throw new Error("comparator test runner cap differs from the pre-push cap");
  console.log(`${TEST_RUNNER_PROTOCOL} ${expected}`);
} else if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const admitted = args[0] === "--admitted";
    if (admitted) args.shift();
    if (args[0] === "--runner-cap") {
      const [, cap, flag, protocol] = args.splice(0, 4);
      if (flag !== "--runner-protocol" || protocol !== TEST_RUNNER_PROTOCOL
        || cap === undefined || testRunnerCap(cap) !== testRunnerCap(process.env[TEST_RUNNER_CAP_ENV])) {
        throw new Error("canonical comparator runner protocol or cap differs from pre-push");
      }
    }
    const [flag, base, ...files] = args;
    if (flag !== "--base" || !base) throw new Error("usage: local-gate-tests.ts --base <merge-base> <files...>");
    // Dispatch before isolation turns remote execution off. The hook already
    // dispatches its admitted half; its isolated comparator and imported test
    // API stay on that machine. The argument survives a fresh process, including
    // local fallback, so no second dispatch can nest inside the first one.
    if (!admitted && process.platform === "linux" && process.env.NODE_ENV !== "test" && process.env.LLV_GATE_RUNNER !== "off") {
      const child = spawn("bash", [path.join(import.meta.dir, "gate-slot.sh"), process.execPath, import.meta.path, "--admitted", ...args], { stdio: "inherit" });
      const forward = (signal: NodeJS.Signals) => {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      };
      process.on("SIGTERM", forward);
      process.on("SIGINT", forward);
      try {
        process.exitCode = await new Promise<number>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 143)));
        });
      } finally {
        process.off("SIGTERM", forward);
        process.off("SIGINT", forward);
      }
    } else {
      if ((await touchedTests(process.cwd(), base, files)).introduced.length) process.exitCode = 1;
    }
  } catch (error) {
    const ending = comparatorEnding(error);
    console.error(ending.line);
    process.exitCode = ending.code;
  }
}
