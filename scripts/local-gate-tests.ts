import { hasActiveGateSandbox, recordGateSandbox, releaseGateSandbox } from "./gateSandboxRecords";
import { gateTaskDiagnostics } from "./gate-tasks";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decodeXML } from "entities";
import { gateInputSnapshot, gateTemporaryRoot, ISOLATED_DIRECTORY_KEYS, isolatedEnvironment, SUPERVISOR_MARGIN_MS } from "./local-gate";
import { cacheDirectory, checkInputEnvironment, environmentFingerprint, fileFingerprint, fingerprint, GateCache, gateToolFiles, installedFingerprint } from "./gate-cache";
import { decisiveRefusal } from "../src/lib/pipelines/publication";
import { cpuWaitBudget } from "../src/lib/runtime/cpuAdmissionBudget";

export interface TestSite { file: string; suite: string; name: string; kind: "test" | "error"; occurrence?: number; selection?: string; provenance?: string; identity?: string }
export interface TestRun { failures: TestSite[]; passed: TestSite[]; elapsedMs: number; completed: string[]; selections?: Record<string, string> }
const escapedTemporaryRoot = path.join(gateTemporaryRoot(), "delegatus-test-comparison-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const privateTestRoot = new RegExp(`${escapedTemporaryRoot}[a-zA-Z0-9]{6}[/\\\\]test-[a-zA-Z0-9]{6}`, "g");
const diagnosticName = (site: TestSite) => site.kind === "error" ? site.name.replace(privateTestRoot, "<sandbox>") : site.name;
const normalizedOwnedIdentities = (text: string) => text
  .replace(/(owned runner: surviving owned processes: )(.*)$/gm, (_whole, prefix: string, members: string) =>
    prefix + (members.trim() ? members.split(/,\s*/).map(() => "<child>").join(", ") : "<no children>"))
  .replace(/(owned test children survived teardown: )(.*?)(; guardian=)/g, (_whole, prefix: string, members: string, guardian: string) =>
    prefix + (members.trim() ? members.split(/,\s*/).map(() => "<child>").join(", ") : "<no children>") + guardian)
  .replace(/(owned test scope children survived teardown: )(.*)$/gm, (_whole, prefix: string, members: string) =>
    prefix + (members.trim() ? members.split(/,\s*/).map(() => "<child>").join(", ") : "<no children>"));
const diagnosticProvenance = (site: TestSite) => normalizedOwnedIdentities(site.provenance ?? "");
// Keep the concrete identities in displayed evidence. A head/base comparison
// of the same survivor failure must not depend on the different PIDs allocated
// to those two isolated runs.
const key = (site: TestSite) => JSON.stringify([site.file, site.suite,
  site.identity ?? (site.kind === "error" ? normalizedOwnedIdentities(diagnosticName(site))
    : diagnosticName(site)), site.kind, site.selection ?? "full", diagnosticProvenance(site)]);
const occurrenceKey = (site: TestSite) => JSON.stringify([site.file, site.suite, site.name, site.kind, site.selection ?? "full", site.occurrence ?? 0]);
const comparisonKey = (site: TestSite) => site.kind === "test" && site.occurrence !== undefined
  ? JSON.stringify([occurrenceKey(site), site.provenance ?? ""]) : key(site);
const mergeObservedSites = (first: readonly TestSite[], retry: readonly TestSite[]) => {
  const merged = [...first];
  const counts = new Map<string, number>();
  for (const site of first) counts.set(comparisonKey(site), (counts.get(comparisonKey(site)) ?? 0) + 1);
  const retryCounts = new Map<string, number>();
  for (const site of retry) retryCounts.set(comparisonKey(site), (retryCounts.get(comparisonKey(site)) ?? 0) + 1);
  for (const [identity, count] of retryCounts) {
    const missing = count - (counts.get(identity) ?? 0);
    if (missing > 0) merged.push(...retry.filter(site => comparisonKey(site) === identity).slice(0, missing));
  }
  return merged;
};
const collapseDiagnosticSelections = (sites: readonly TestSite[]) => {
  const tests = sites.filter(site => site.kind !== "error");
  const groups = new Map<string, Map<string, TestSite[]>>();
  for (const site of sites.filter(site => site.kind === "error")) {
    const core = JSON.stringify([site.file, site.suite, diagnosticName(site), site.kind, diagnosticProvenance(site)]);
    const selection = site.selection ?? "full";
    const bySelection = groups.get(core) ?? new Map<string, TestSite[]>();
    const occurrences = bySelection.get(selection) ?? [];
    occurrences.push(site);
    bySelection.set(selection, occurrences);
    groups.set(core, bySelection);
  }
  const diagnostics = [...groups.values()].flatMap(bySelection => [...bySelection.values()].flat());
  return [...tests, ...diagnostics];
};
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const MIN_PHASE_BUDGET_MS = 15 * 60_000;
const COMPARISON_BUDGET_MS = 40 * 60_000;
const FILE_BUDGET_MS = 5 * 60 * 1000;
// Engine selections took eleven minutes at six workers, leaving no room for
// confirmations after a slow full-file baseline. Bound head work to eight owned
// runners in the shared CPU work slice; baseline and retries retain three.
const HEAD_FILE_WORKERS = 8;
const NESTED_FILE_WORKERS = 2;

/** Expand larger selections gradually. Head, baseline and confirmations
 * also share the comparison ceiling. */
export function comparisonPhaseBudgetMs(fileCount: number): number {
  return Math.min(COMPARISON_BUDGET_MS, MIN_PHASE_BUDGET_MS + Math.ceil(Math.max(0, fileCount - 30) / 4) * 60_000);
}

const nestedComparisonFile = (file: string): boolean => {
  const relative = file.split(path.sep).join("/");
  return /^scripts\/(?:local-gate(?:-tests)?(?:\.|$)|gate-slot\.|owned-runner\.|compiler-admission\.|check-worker-broker\.|merge-batch\.|privacy-)/.test(relative)
    || /^src\/lib\/pipelines\/(?:git|parkedPublication|publicationRecovery|stageAttemptPush|stageCommitRepair|stagePublicationRepair)\./.test(relative)
    || relative === "src/lib/git/agentHistoryGuard.test.ts";
};

/** Limit fixtures that run their own test runners or repeatedly launch Git
 * and its hooks. Ordinary files can still use the remaining workers. */
export function comparisonFileWorkers(files: readonly string[], ceiling: number, sharedPortable = false): number {
  const nested = files.filter(nestedComparisonFile).length;
  if (nested && sharedPortable) return 1;
  return Math.min(ceiling, files.length - nested + Math.min(nested, NESTED_FILE_WORKERS));
}

export const FLAKY_RERUNS = 3;
export const FLAKY_BUDGET_MS = 5 * 60 * 1000;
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
  // Filtered workers can throw before recording a file result. Inspect every
  // rejection, including the peer of a timed-out confirmation side.
  if (diagnostics.length || rejected.some(worker => !(worker.reason instanceof BudgetExhausted))) {
    throw new Error([...rejected.map(worker => worker.reason instanceof Error ? worker.reason.message : String(worker.reason)), ...diagnostics].join("\n"));
  }
  throw rejected[0]!.reason;
}
const selectionFor = (sites: readonly TestSite[] | undefined) => {
  const tests = sites?.filter(site => site.kind !== "error");
  if (!tests?.length) return "full";
  return JSON.stringify([...new Set(testNameFilter(tests))].sort());
};
const RUNNER_ERROR = "<runner error> ";
const runnerAbortEvidence = (output: string, root: string, privateRoot: string) => output
  .replace(privateRoot, "<sandbox>").split(root).join("<checkout>")
  .replace(/\x1b\[[0-9;]*m/g, "")
  .split("\n").filter(line => !/^gate-slot:/.test(line) && !/^delegatus-gate-[\w-]+\.service:/.test(line))
  .join("\n").replace(/; elapsed \d+ms/g, "").trim().slice(-12_000);
export const runnerAbortIdentity = (evidence: string, status: string | number) => JSON.stringify([status, evidence.split("\n")
  .filter(line => !/^\s*(?:✓|✔|PASS)\s/.test(line) && !/^\s*\d+ pass(?:ed)?\b/i.test(line)
    && !/^\s*(?:Ran |Finished in |Duration:)/i.test(line))
  .join("\n").trim()]);
function observedOutputFailures(output: string, file: string, selection: string): TestSite[] {
  const failures: TestSite[] = [];
  const lines = output.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index]!.match(/^\s*(?:\(fail\)|[✗×])\s+(.+?)(?:\s+\[[\d.]+ms\])?\s*$/);
    if (!match) continue;
    const name = match[1]!.trim();
    if (!name) continue;
    const occurrence = failures.filter(site => site.name === name).length;
    failures.push({ file, suite: "", name, kind: "test", occurrence, selection,
      provenance: lines.slice(index + 1).find(line => /^\s*(?:error|Error|AssertionError|TypeError|RangeError):/.test(line.trim()))?.trim() });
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
      .map(value => value.split(root).join("<checkout>").replace(privateTestRoot, "<sandbox>")).join("\n");
    output.push({ file, suite: testcase.classname ?? "", name: testcase.name, kind: "test", occurrence,
      selection, provenance: signature });
  }
  return output;
}
interface Counts { pass: number; fail: number }
interface FlakySite extends TestSite { base: Counts; head: Counts }
const occurrenceCount = (sites: readonly TestSite[], site: TestSite) => sites.filter(other => occurrenceKey(other) === occurrenceKey(site)).length;
const fileDiagnostics = (run: TestRun) => run.failures.filter(site => site.kind === "error");
const describeDiagnostics = (sites: readonly TestSite[]) => sites.map(site => `${site.file}: ${diagnosticName(site)}`).join("; ");
const matchedDiagnosticCounts = (base: readonly TestSite[], head: readonly TestSite[]) => {
  const remaining = new Map<string, number>();
  for (const site of base) remaining.set(key(site), (remaining.get(key(site)) ?? 0) + 1);
  const matched = new Map<string, number>();
  for (const site of head) {
    const identity = key(site), count = remaining.get(identity) ?? 0;
    if (!count) continue;
    remaining.set(identity, count - 1);
    matched.set(identity, (matched.get(identity) ?? 0) + 1);
  }
  return matched;
};

/** Confirm new assertion failures and collect file diagnostics from the same
 * samples. A first-sample match is already PRE-EXISTING. Mixed assertion
 * results retire the occurrence as FLAKY. File diagnostics are compared by
 * identity, and missing samples cannot certify a recovery.
 */
export async function confirmFailures(base: TestRun, head: TestRun, rerun: (side: "base" | "head", sites: readonly TestSite[]) => TestRun | Promise<TestRun>) {
  const comparison = compareTests(base, head);
  const baseAssertions = base.failures.filter(site => site.kind === "test");
  const baseDiagnostics = fileDiagnostics(base);
  let observedBaseDiagnostics = [...baseDiagnostics];
  let observedHeadDiagnostics = [...fileDiagnostics(head)];
  let retainedHeadDiagnostics = [...fileDiagnostics(head)];
  const recoveredDiagnosticKeys = new Set<string>();
  let pendingHeadDiagnostics: TestSite[] = [];
  const establishedDiagnosticMatches = matchedDiagnosticCounts(observedBaseDiagnostics, observedHeadDiagnostics);
  const rememberDiagnosticPair = (baseRun: TestRun, headRun: TestRun) => {
    observedBaseDiagnostics = mergeObservedSites(observedBaseDiagnostics, fileDiagnostics(baseRun));
    observedHeadDiagnostics = mergeObservedSites(observedHeadDiagnostics, fileDiagnostics(headRun));
    const judged = compareTests({ ...base, failures: observedBaseDiagnostics }, { ...head, failures: observedHeadDiagnostics });
    comparison.introduced = [...comparison.introduced.filter(site => site.kind === "test"), ...judged.introduced];
    comparison.preexisting = [...comparison.preexisting.filter(site => site.kind === "test"), ...judged.preexisting];
    comparison.fixed = [...comparison.fixed.filter(site => site.kind === "test"), ...judged.fixed];
    comparison.absent = [...comparison.absent.filter(site => site.kind === "test"), ...judged.absent];
    for (const [identity, count] of matchedDiagnosticCounts(fileDiagnostics(baseRun), fileDiagnostics(headRun))) {
      establishedDiagnosticMatches.set(identity, Math.max(establishedDiagnosticMatches.get(identity) ?? 0, count));
    }
  };
  const initialAssertions = new Set(head.failures.filter(site => site.kind === "test").map(comparisonKey));
  const needsConfirmation = (site: TestSite) => site.kind === "test" && initialAssertions.has(comparisonKey(site));
  const flaky: FlakySite[] = [];
  // A completed file can still report an unhandled rejection after a timed-out
  // test. Re-run that entire file once before a transient diagnostic parks a
  // lane. Ownership, incomplete reports and failed cleanup remain decisive.
  const diagnostics = comparison.introduced.filter(site => site.kind === "error" && site.name.startsWith("<between-tests error> "));
  let diagnosticRetryCompleted = false;
  try {
    if (diagnostics.length) {
      const files = new Set(diagnostics.map(site => site.file));
      const samples = await Promise.allSettled((["base", "head"] as const).map(async side => {
        const run = await rerun(side, diagnostics);
        const incomplete = fileDiagnostics(run).filter(site => !run.completed.includes(site.file)
          && (side === "head" || !baseDiagnostics.some(known => key(known) === key(site))));
        if (incomplete.length) throw new Error(`${side} diagnostic retry: ${describeDiagnostics(incomplete)}`);
        if (side === "head" && [...files].some(file => !run.completed.includes(file))) throw new Error("head diagnostic retry: incomplete file");
        return run;
      }));
      assertWorkersSucceeded(samples);
      const baseRetry = samples[0]!.value, retry = samples[1]!.value;
      rememberDiagnosticPair(baseRetry, retry);
      const observedBase = { ...base, failures: [...baseAssertions, ...observedBaseDiagnostics] };
      const initial = compareTests(observedBase, head);
      const recovered = new Set<string>();
      for (const site of initial.introduced.filter(site => diagnostics.includes(site))) {
        if (retry.failures.some(other => key(other) === key(site))) continue;
        recovered.add(key(site));
        recoveredDiagnosticKeys.add(key(site));
        flaky.push({ ...site, base: { pass: base.completed.includes(site.file) ? 1 : 0, fail: 0 }, head: { pass: 1, fail: 1 } });
      }
      retainedHeadDiagnostics = mergeObservedSites(retainedHeadDiagnostics, fileDiagnostics(retry));
      comparison.introduced = initial.introduced.filter(site => !recovered.has(key(site)));
      // Compare the complete retry against the base so base occurrences are
      // consumed once. Merge the two samples by maximum multiplicity: repeated
      // observations do not inflate evidence, while an extra retry occurrence
      // remains visible even when its identity appeared in the first sample.
      const retried = compareTests(observedBase, retry);
      comparison.introduced = mergeObservedSites(comparison.introduced, retried.introduced);
      comparison.preexisting = mergeObservedSites(initial.preexisting, retried.preexisting);
      comparison.fixed = mergeObservedSites(initial.fixed, retried.fixed);
      comparison.absent = mergeObservedSites(initial.absent, retried.absent);
      diagnosticRetryCompleted = true;
    }
    // Only assertions in the initial sample have the occurrence counts required
    // for filtered confirmation. New retry failures above remain blocking.
    const candidates = [...new Map(comparison.introduced.filter(needsConfirmation).map(site => [occurrenceKey(site), site])).values()];
    if (!candidates.length) return { ...comparison, flaky, baseDiagnostics: observedBaseDiagnostics };
    const evidence = candidates.map(site => ({ site,
      base: { pass: occurrenceCount(base.passed, site), fail: occurrenceCount(base.failures, site) },
      head: { pass: occurrenceCount(head.passed, site), fail: occurrenceCount(head.failures, site) },
      baseRetryFailed: false,
      headRetryPassed: false,
    }));
    for (let round = 0; round < FLAKY_RERUNS; round++) {
      // One complete recovery proves intermittency under the existing verdict
      // rule. Spend later rounds only on occurrences still able to refuse.
      const pending = evidence.filter(item => !item.baseRetryFailed && !item.headRetryPassed);
      if (!pending.length) break;
      const sites = pending.map(item => item.site);
      const sides = ["base", "head"] as const;
      // The two isolated sides owe the same samples and share one deadline.
      // Await both even on refusal so no owned runner outlives this round.
      const observed: Partial<Record<(typeof sides)[number], TestRun>> = {};
      const samples = await Promise.allSettled(sides.map(async side => {
        let run: TestRun;
        try { run = await rerun(side, sites); }
        catch (error) {
          if (error instanceof BudgetExhausted && error.partial) observed[side] = error.partial;
          throw error;
        }
        observed[side] = run;
        for (const item of pending) {
          const first = side === "base" ? base : head;
          if (occurrenceCount(run.failures, item.site) + occurrenceCount(run.passed, item.site)
            !== occurrenceCount(first.failures, item.site) + occurrenceCount(first.passed, item.site)) {
            throw new Error(`${side} rerun: missing or skipped test ${item.site.file}: ${item.site.name}`);
          }
        }
        return run;
      }));
      // A complete paired sample can compare hook and between-tests errors
      // alongside the filtered assertions. If either sample is unusable, a
      // newly observed diagnostic still prevents a capacity-only verdict.
      const unpaired = sides.flatMap(side => {
        const run = observed[side];
        const seen = new Map<string, number>();
        const errors = run && fileDiagnostics(run).filter(site => {
          const identity = key(site), occurrence = (seen.get(identity) ?? 0) + 1;
          seen.set(identity, occurrence);
          const counterpart = observed[side === "base" ? "head" : "base"];
          const counterpartCount = counterpart ? occurrenceCount(fileDiagnostics(counterpart), site) : 0;
          return occurrence > Math.max(establishedDiagnosticMatches.get(identity) ?? 0, counterpartCount);
        });
        return errors?.length ? [`${side} rerun: incomplete runner or between-tests error: ${describeDiagnostics(errors)}`] : [];
      });
      if (observed.head) {
        const counts = new Map<string, number>();
        for (const site of fileDiagnostics(observed.head)) counts.set(key(site), (counts.get(key(site)) ?? 0) + 1);
        const newIdentities = new Set([...counts].filter(([identity, count]) =>
          count > (establishedDiagnosticMatches.get(identity) ?? 0)).map(([identity]) => identity));
        pendingHeadDiagnostics = mergeObservedSites(pendingHeadDiagnostics,
          fileDiagnostics(observed.head).filter(site => newIdentities.has(key(site))));
      }
      // Keep diagnostics from a completed peer even if its sibling hit the
      // shared deadline. The catch path compares these observations with the
      // established base evidence and can still issue a decisive NEW refusal.
      if (observed.base) observedBaseDiagnostics = mergeObservedSites(observedBaseDiagnostics, fileDiagnostics(observed.base));
      if (observed.head) observedHeadDiagnostics = mergeObservedSites(observedHeadDiagnostics, fileDiagnostics(observed.head));
      assertWorkersSucceeded(samples, unpaired);
      const baseRetry = samples[0]!.value, headRetry = samples[1]!.value;
      rememberDiagnosticPair(baseRetry, headRetry);
      // Keep the established report order while rejudging diagnostics. The
      // filtered assertion results still go through the occurrence counts.
      const observedHead = mergeObservedSites(head.failures.filter(site => site.kind === "error"), fileDiagnostics(headRetry));
      const retried = compareTests({ ...base, failures: [...baseAssertions, ...observedBaseDiagnostics] }, {
        ...head, failures: [...head.failures.filter(site => site.kind === "test"),
          ...comparison.introduced.filter(site => site.kind === "test" && !needsConfirmation(site)), ...observedHead],
        selections: { ...head.selections, ...headRetry.selections },
      });
      comparison.introduced = [...retried.introduced.filter(site => site.kind === "test"), ...comparison.introduced.filter(site => site.kind === "error")];
      // The retry comparison already includes the maximum observed diagnostic
      // multiplicity. Carrying old PRE-EXISTING rows forward would duplicate
      // the same base evidence once per confirmation round.
      comparison.preexisting = [...retried.preexisting.filter(site => site.kind === "test"),
        ...mergeObservedSites(comparison.preexisting.filter(site => site.kind === "error"), retried.preexisting.filter(site => site.kind === "error"))];
      comparison.fixed = [...retried.fixed.filter(site => site.kind === "test"),
        ...mergeObservedSites(comparison.fixed.filter(site => site.kind === "error"), retried.fixed.filter(site => site.kind === "error"))];
      comparison.absent = [...retried.absent.filter(site => site.kind === "test"),
        ...mergeObservedSites(comparison.absent.filter(site => site.kind === "error"), retried.absent.filter(site => site.kind === "error"))];
      for (const [index, side] of sides.entries()) {
        const run = samples[index]!.value;
        for (const item of pending) {
          const fail = run.failures.filter(site => site.kind === "test" && comparisonKey(site) === comparisonKey(item.site)).length;
          const pass = occurrenceCount(run.passed, item.site);
          if (side === "base" && fail) item.baseRetryFailed = true;
          if (side === "head" && pass) item.headRetryPassed = true;
          item[side].pass += pass; item[side].fail += fail;
        }
      }
    }
    const flakyOccurrences = new Set<string>();
    for (const item of evidence) {
      // Keep evidence attached to its duplicate assertion. A base retry failure
      // and a different occurrence's head recovery cannot cancel each other.
      if (!item.baseRetryFailed && !item.headRetryPassed) continue;
      flakyOccurrences.add(occurrenceKey(item.site));
      flaky.push({ ...item.site, base: item.base, head: item.head });
    }
    const keepNonFlaky = (sites: TestSite[]) => sites.filter(site => !flakyOccurrences.has(occurrenceKey(site)));
    return { ...comparison, introduced: keepNonFlaky(comparison.introduced), preexisting: keepNonFlaky(comparison.preexisting), flaky,
      baseDiagnostics: observedBaseDiagnostics };
  } catch (error) {
    // Every exceptional exit retains refusals already established against
    // the base, including retry-only assertions outside filtered confirmation.
    // Initial assertions and between-tests errors still owe their existing
    // confirmations; an ordinary runner deadline alone remains retryable.
    const partialHead = mergeObservedSites(retainedHeadDiagnostics, pendingHeadDiagnostics)
      .filter(site => !recoveredDiagnosticKeys.has(key(site)));
    const partialDiagnostics = compareTests({ ...base, failures: observedBaseDiagnostics },
      { ...head, failures: [...head.failures.filter(site => site.kind !== "error"), ...partialHead] }).introduced.filter(site => site.kind === "error");
    const retainedDiagnostics = diagnosticRetryCompleted ? partialDiagnostics
      : mergeObservedSites(comparison.introduced.filter(site => site.kind === "error"), partialDiagnostics);
    const retained = comparison.introduced.filter(site => site.kind === "test"
      ? !needsConfirmation(site)
      : false).concat(retainedDiagnostics.filter(site => site.name !== `${RUNNER_ERROR}runner did not finish (124)`
        && (diagnosticRetryCompleted || !site.name.startsWith("<between-tests error> "))));
    if (!retained.length) throw error;
    throw new Error([error instanceof Error ? error.message : String(error),
      ...retained.map(site => `NEW ${site.file}: ${site.suite ? `${site.suite} > ` : ""}${diagnosticName(site)}`)].join("\n"));
  }
}

/** Match occurrences, so a duplicate test name cannot hide an additional failure. */
export function compareTests(base: TestRun, head: TestRun) {
  const remaining = new Map<string, number>();
  for (const site of base.failures) remaining.set(comparisonKey(site), (remaining.get(comparisonKey(site)) ?? 0) + 1);
  const introduced: TestSite[] = [], preexisting: TestSite[] = [];
  for (const site of head.failures) {
    const identity = comparisonKey(site), count = remaining.get(identity) ?? 0;
    if (count) { preexisting.push(site); remaining.set(identity, count - 1); }
    else introduced.push(site);
  }
  const passes = new Map<string, number>();
  for (const site of head.passed) passes.set(occurrenceKey(site), (passes.get(occurrenceKey(site)) ?? 0) + 1);
  const fixed: TestSite[] = [], absent: TestSite[] = [];
  for (const site of base.failures) {
    const identity = comparisonKey(site), count = remaining.get(identity) ?? 0;
    if (!count) continue;
    remaining.set(identity, count - 1);
    const passed = passes.get(occurrenceKey(site)) ?? 0;
    const sameSelection = site.kind !== "error" || (head.selections?.[site.file] ?? "full") === (site.selection ?? "full");
    if (site.kind === "error" && head.completed.includes(site.file) && !sameSelection) continue;
    if (passed || (site.kind === "error" && head.completed.includes(site.file))) {
      fixed.push(site);
      passes.set(occurrenceKey(site), passed - 1);
    }
    else absent.push(site);
  }
  return { introduced, preexisting, fixed, absent };
}

/** Bun's JUnit format retains describe ancestry and handles multiline/escaped names.
 * Validate totals; a truncated report must never certify a baseline.
 */
export function parseReport(xml: string, output: string, file: string, root: string, filtered: boolean | string = false): Omit<TestRun, "elapsedMs" | "completed"> {
  const attributes = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1]!, decodeXML(m[2]!)]));
  const provenance = (text: string) => {
    const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
    const start = lines.findIndex(line => /^(?:[\w.]*Error|error):/.test(line));
    const diagnostic = start < 0 ? lines : lines.slice(start);
    const firstFrame = diagnostic.findIndex(line => /^(?:[-*]\s+)?at\s/.test(line));
    const message = firstFrame < 0 ? diagnostic : diagnostic.slice(0, firstFrame);
    const frames = diagnostic.filter(line => /^(?:[-*]\s+)?at\s/.test(line));
    return [...message, ...frames].map(line => line.split(root).join("<checkout>")
      .replace(privateTestRoot, "<sandbox>").replace(/\x1b\[[0-9;]*m/g, "")).join("\n");
  };
  const selection = typeof filtered === "string" ? filtered : filtered ? "filtered" : "full";
  const opening = xml.match(/<testsuites\b[^>]*>/)?.[0];
  if (!opening || !xml.trimEnd().endsWith("</testsuites>")) throw new Error("missing or incomplete JUnit report");
  const totals = attributes(opening);
  const failures: TestSite[] = [], passed: TestSite[] = [];
  let tests = 0, namedFailures = 0;
  const testcaseOccurrences = new Map<string, number>();
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attrs = attributes(match[1]!);
    if (attrs.name === undefined || attrs.file !== file) throw new Error("JUnit testcase has an invalid identity");
    tests++;
    const identity = JSON.stringify([attrs.classname ?? "", attrs.name]);
    const occurrence = testcaseOccurrences.get(identity) ?? 0;
    testcaseOccurrences.set(identity, occurrence + 1);
    const site: TestSite = { file, suite: attrs.classname ?? "", name: attrs.name, kind: "test", occurrence };
    if (/<(?:failure|error)\b/.test(match[2] ?? "")) {
      // Bun gives failing lifecycle hooks a line-less "(unnamed)" testcase.
      // It cannot be selected by a test-name filter. Keep the real diagnostic
      // blocking, including the survivor names from the ownership afterAll.
      if (attrs.name === "(unnamed)" && attrs.line === undefined) {
        const tag = match[2]!.match(/<(?:failure|error)\b[^>]*>/)?.[0];
        const message = tag ? attributes(tag).message : undefined;
        if (!message) throw new Error("unidentified JUnit hook failure");
        const body = decodeXML((match[2] ?? "").replace(/<[^>]*>/g, " "));
        const type = tag ? attributes(tag).type : undefined;
        failures.push({ file, suite: site.suite, name: `<hook error> ${type ? `${type}: ` : ""}${message.split(root).join("<checkout>")}`, kind: "error",
          selection, provenance: provenance(`${type ? `${type}\n` : ""}${body}`) });
      } else {
        const diagnostic = (match[2] ?? "").match(/<(failure|error)\b([^>]*)>([\s\S]*?)<\/\1>/);
        if (diagnostic) {
          const detail = attributes(`<${diagnostic[1]}${diagnostic[2]}>`);
          const body = decodeXML(diagnostic[3]!.replace(/<[^>]*>/g, " ")).trim();
          const frames = body.split("\n").map(line => line.trim()).filter(line => /^(?:[-*] )?at\s/.test(line));
          const signature = [detail.type ?? diagnostic[1]!, detail.message ?? body, ...frames]
            .map(value => value.split(root).join("<checkout>").replace(privateTestRoot, "<sandbox>")).join("\n");
          failures.push({ ...site, provenance: signature });
        } else failures.push(site);
      }
      namedFailures++;
    }
    else if (!/<skipped\b/.test(match[2] ?? "")) passed.push(site);
  }
  if (tests !== Number(totals.tests) || namedFailures !== Number(totals.failures) || (!tests && !filtered)) throw new Error("JUnit totals incomplete or no tests executed");
  // Bun omits out-of-test exceptions from JUnit. Keep these visible as named
  // file-level diagnostics instead of losing them beside an existing assertion.
  let errors = 0;
  const headers = [...output.matchAll(/^# Unhandled error between tests\s*$/gm)];
  for (const [index, header] of headers.entries()) {
    const start = header.index! + header[0].length;
    const end = headers[index + 1]?.index ?? output.length;
    const block = output.slice(start, end);
    const separators = [...block.matchAll(/^[-]{5,}\s*$/gm)];
    // Exception text may itself contain Bun's divider line. The actual closing
    // boundary is the final divider in this diagnostic block; a missing one
    // leaves the report ambiguous and cannot certify a base match.
    if (separators.length < 2) throw new Error("ambiguous between-tests diagnostic boundary");
    const body = block.slice(separators[0]!.index! + separators[0]![0].length, separators.at(-1)!.index).trim();
    const message = body.match(/^(?:[\w.]*Error|error):[^\n]*/m)?.[0];
    if (!message) throw new Error("unidentified error between tests");
    errors++;
    failures.push({ file, suite: "", name: `<between-tests error> ${message.split(root).join("<checkout>")}`, kind: "error",
      selection, provenance: provenance(body) });
  }
  const reportedErrors = Number(output.match(/^\s*(\d+) errors?\s*$/m)?.[1] ?? 0);
  if (errors !== reportedErrors) throw new Error("incomplete between-tests error diagnostics");
  return { failures, passed };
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
  now: () => number;
  budgets: TestBudgets;
  comparisonDeadline: number;
  log: (line: string) => void;
  sites?: readonly TestSite[];
  confirmationDeadline?: number;
  workers?: number;
  reserveFileBudget?: boolean;
  onFailure?: () => void;
  onFile?: (run: TestRun, cleanupConfirmed: boolean) => void;
}
export function confirmedFileCleanup(input: { platform: string; exitCode: number; survivors?: string; taskPeak?: string | null;
  output: string; cloudCleanup: boolean; receipt?: string; token: string }): boolean {
  if (input.platform !== "linux" || input.exitCode !== 0 || input.survivors) return false;
  if (input.cloudCleanup) return input.receipt === input.token;
  return !!input.taskPeak && !input.output.includes("portable cleanup")
    && !input.output.includes("no reachable systemd user manager");
}
const fileRunnerPath = (env: NodeJS.ProcessEnv) => `${path.dirname(process.execPath)}${path.delimiter}${env.PATH ?? ""}`;
const sharesPortableRunner = () => process.platform === "linux" && Number(process.env.LLV_PORTABLE_TEST_RUNNER_PID) > 0;
async function runFiles(root: string, files: readonly string[], sandbox: string, inherited: NodeJS.ProcessEnv, label: string, options: FileRunOptions): Promise<TestRun> {
  const started = performance.now(), failures: TestSite[] = [], passed: TestSite[] = [], completed: string[] = [];
  const { now, budgets } = options;
  const deadline = Math.min(now() + budgets.runMs, options.comparisonDeadline, options.confirmationDeadline ?? Infinity);
  const budgetLabel = deadline === options.comparisonDeadline ? "comparison" : options.confirmationDeadline === undefined ? "phase" : "flaky rerun";
  const results: TestRun[] = new Array(files.length);
  const selections: Record<string, string> = {};
  const runFile = async (index: number) => {
    const file = files[index]!;
    const fileStarted = performance.now();
    const failures: TestSite[] = [], passed: TestSite[] = [], completed: string[] = [];
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) throw new BudgetExhausted(`${label}: test run exceeded its ${budgetLabel} budget; ${results.filter(run => run?.completed.length).length} of ${files.length} files completed`);
    if (options.reserveFileBudget && remaining < budgets.fileMs + SUPERVISOR_MARGIN_MS) {
      throw new BudgetExhausted(`${label}: remaining run budget cannot fit a full file and its cleanup; ${results.filter(run => run?.completed.length).length} of ${files.length} pending files completed`);
    }
    const sites = options.sites?.filter(site => site.file === file);
    const filtered = !!sites && !sites.some(site => site.kind === "error");
    const filter = filtered ? testNameFilter(sites) : [];
    const selection = filtered ? selectionFor(sites) : "full";
    selections[file] = selection;
    const privateRoot = recordGateSandbox(mkdtempSync(path.join(sandbox, "test-")));
    const env = isolatedEnvironment(privateRoot, inherited);
    // HOME is private before this Bun process starts. The preload verifies it
    // against os.homedir(); binding it avoids a second owned service with an
    // independent deadline. Windows still needs its USERPROFILE re-entry.
    if (process.platform === "linux") env.LLV_TEST_STARTUP_HOME = env.HOME;
    // The outer heavy gate retains its shared machine admission. Synthetic
    // stage tickets created inside a test belong only to that test's sandbox.
    env.LLV_GATE_LOCK_DIR = path.join(privateRoot, "cpu-gate");
    mkdirSync(env.LLV_GATE_LOCK_DIR, { recursive: true });
    env.PATH = fileRunnerPath(env);
    env.NO_COLOR = "1"; env.FORCE_COLOR = "0";
    const report = path.join(privateRoot, "junit.xml"), log = path.join(privateRoot, "output.log");
    const cleanupReceipt = path.join(privateRoot, "owned-cleanup.complete"), cleanupToken = randomUUID();
    env.LLV_OWNED_RUN_COMPLETION_RECEIPT = cleanupReceipt;
    env.LLV_OWNED_RUN_COMPLETION_TOKEN = cleanupToken;
    const fd = openSync(log, "w");
    let result: Bun.Subprocess;
    let exitCode: number;
    let cleanupConfirmed = false;
    let taskPeak: string | null = null;
    let survivors: string | undefined;
    try {
      const fileMs = Math.min(budgets.fileMs, remaining);
      // The outer clock starts before systemd starts the inner service. Give
      // that service time to enforce its own deadline and drain its cgroup.
      // Both clocks still exclude independently observed CPU queue waits.
      result = Bun.spawn({ cmd: [process.execPath, path.join(import.meta.dir, "owned-runner.ts"), "--budget", String(fileMs + SUPERVISOR_MARGIN_MS), process.execPath, path.join(import.meta.dir, "owned-runner.ts"), ...(process.platform === "linux" ? [] : ["--portable"]), process.execPath, "test", `./${file}`, "--timeout=60000", "--reporter=junit", `--reporter-outfile=${report}`, ...filter],
        cwd: root, env: { ...env, LLV_OWNED_RUN_TIMEOUT_MS: String(fileMs) }, stdio: ["ignore", fd, fd],
      });
      exitCode = await result.exited;
    } finally { closeSync(fd); }
    const cutShort = exitCode === 124 && remaining < budgets.fileMs;
    // The owned runner ends the service cgroup. A group number after the root
    // exits is neither a bound handle nor proof against PID reuse.
    try {
      const output = readFileSync(log, "utf8"), lines = output.split("\n");
      survivors = lines.find(line => line.startsWith("owned runner: surviving owned processes:"));
      const task = gateTaskDiagnostics(output);
      taskPeak = task.peak;
      if (exitCode !== 0 && task.failure) throw new Error(task.failure);
      const observed = existsSync(report) ? observedJUnitFailures(readFileSync(report, "utf8"), file, root, selection)
        : observedOutputFailures(output, file, selection);
      if (cutShort) {
        // Preserve completed assertions from a partial JUnit report. The file
        // remains incomplete, so only an observed candidate failure can be judged.
        failures.push(...observed);
        results[index] = { failures, passed, completed, elapsedMs: 0 };
        const refusal = lines.find(line => decisiveRefusal(line.trim()));
        if (refusal) throw new Error(`${label}: ${file}: runner did not finish (124); ${refusal.trim()}`);
        throw new BudgetExhausted(`${label}: ${file}: runner did not finish (124); ${budgetLabel} budget exhausted`);
      }
      const fileTimedOut = exitCode === 124 && output.includes("owned runner: deadline expired");
      if (fileTimedOut) {
        if (filtered && observed.length) {
          throw new Error(`runner did not finish (124); observed failed tests: ${observed.map(site => `${site.suite ? `${site.suite} > ` : ""}${site.name}`).join(", ")}`);
        }
        if (filtered) throw new Error("runner did not finish (124)");
        failures.push(...observed);
        failures.push({ file, suite: "", name: `${RUNNER_ERROR}runner did not finish (124)`, kind: "error", selection,
          identity: runnerAbortIdentity(runnerAbortEvidence(output, root, privateRoot), exitCode) });
        if (survivors) appendOwnershipFailure(failures, file, survivors, selection);
        options.onFailure?.();
      } else if (result.signalCode || ![0, 1].includes(exitCode)) {
        const evidence = runnerAbortEvidence(output, root, privateRoot);
        if (!evidence) throw new Error(`runner did not finish (${result.signalCode ?? exitCode}); cause unavailable`);
        if (filtered) throw new Error(`runner did not finish (${result.signalCode ?? exitCode}): ${evidence}`);
        const status = result.signalCode ?? exitCode;
        const abort = { file, suite: "", name: `${RUNNER_ERROR}runner did not finish (${status}): ${evidence}`,
          kind: "error" as const, selection, identity: runnerAbortIdentity(evidence, status) };
        failures.push(...observed, abort);
        options.onFailure?.();
      } else {
        const parsed = parseReport(readFileSync(report, "utf8"), output, file, root, selection);
        // A complete report still needs the service's ownership verdict.
        // Retain it so cleanup fixed on head can recover a broken baseline.
        if (survivors && exitCode !== 0) {
          appendOwnershipFailure(parsed.failures, file, survivors, selection);
        }
        if ((exitCode === 0) !== (parsed.failures.length === 0)) {
          throw new Error(`runner exit disagrees with its report${survivors ? `; ${survivors}` : ""}`);
        }
        // Portable cleanup is best effort and can miss detached descendants.
        // Its result remains observable but cannot certify later file reuse.
        cleanupConfirmed = confirmedFileCleanup({ platform: process.platform, exitCode, survivors, taskPeak: task.peak, output,
          cloudCleanup: env.LLV_GATE_CHECKPOINT_CLEANUP === "cloud-owned-runner",
          receipt: existsSync(cleanupReceipt) ? readFileSync(cleanupReceipt, "utf8") : undefined, token: cleanupToken });
        failures.push(...parsed.failures); passed.push(...parsed.passed); completed.push(file);
        if (parsed.failures.length) options.onFailure?.();
      }
    } catch (error) {
      if (error instanceof BudgetExhausted) throw error;
      if (cutShort) throw error;
      const cause = error instanceof Error ? error.message : String(error);
      const message = survivors && !cause.includes(survivors) ? `${cause}; ${survivors}` : cause;
      if (filtered) {
        const detail = `${label}: ${file}: ${message}; elapsed ${(performance.now() - started).toFixed(0)}ms`;
        if (message === "runner did not finish (124)") {
          const budget = options.confirmationDeadline === undefined ? "test run" : "flaky rerun";
          throw new BudgetExhausted(`${detail}; ${budget} budget exhausted`);
        }
        throw new Error(detail);
      }
      // A caller's TMPDIR may sit inside its checkout. Normalize the report
      // sandbox before replacing that checkout prefix on only the head side.
      failures.push({ file, suite: "", name: `${RUNNER_ERROR}${message.replace(privateTestRoot, "<sandbox>").split(root).join("<checkout>")}`, kind: "error", selection });
    } finally { releaseGateSandbox(privateRoot); }
    const elapsedMs = performance.now() - fileStarted;
    const hint = label === "head" && elapsedMs > budgets.fileMs / 2
      ? `; over half the ${budgets.fileMs / 1000} s file budget; split it` : "";
    results[index] = { failures, passed, completed, elapsedMs: 0 };
    options.onFile?.(results[index]!, cleanupConfirmed);
    options.log(`touched-tests: ${label} file ${file}: ${elapsedMs.toFixed(0)}ms wall; ${failures.length} failures; ${completed.length ? "complete" : "incomplete"}${hint}${taskPeak ? `; ${taskPeak}` : ""}`);
  };
  const parallelism = comparisonFileWorkers(files, options.workers ?? 3, sharesPortableRunner());
  const ordinary: number[] = [], nested: number[] = [];
  files.forEach((file, index) => (nestedComparisonFile(file) ? nested : ordinary).push(index));
  let nextOrdinary = 0, nextNested = 0, nestedRunning = 0;
  if (files.length) options.log(`touched-tests: ${label} selected ${files.length} files with ${parallelism} file workers`);
  const workers = await Promise.allSettled(Array.from({ length: parallelism }, async () => {
    for (;;) {
      const ordinaryIndex = ordinary[nextOrdinary];
      const nestedIndex = nestedRunning < NESTED_FILE_WORKERS ? nested[nextNested] : undefined;
      if (ordinaryIndex === undefined && nestedIndex === undefined) return;
      const useNested = nestedIndex !== undefined && (ordinaryIndex === undefined || nestedIndex < ordinaryIndex);
      const index = useNested ? nested[nextNested++]! : ordinary[nextOrdinary++]!;
      if (useNested) nestedRunning++;
      try { await runFile(index); }
      finally { if (useNested) nestedRunning--; }
    }
  }));
  // All owned runners have settled. Preserve completed evidence when the
  // shared deadline stopped a sibling so confirmation can judge it against
  // the paired side before choosing a verdict.
  const diagnostics = results.flatMap(run => run?.failures.filter(site => site.kind === "error"
    && site.name !== `${RUNNER_ERROR}runner did not finish (124)`) ?? []);
  const rejected = workers.filter((worker): worker is PromiseRejectedResult => worker.status === "rejected");
  if (rejected.length && rejected.every(worker => worker.reason instanceof BudgetExhausted)) {
    const partial: TestRun = { failures: results.flatMap(run => run?.failures ?? []),
      passed: results.flatMap(run => run?.passed ?? []), completed: results.flatMap(run => run?.completed ?? []),
      elapsedMs: performance.now() - started };
    const deadline = rejected[0]!.reason as BudgetExhausted;
    deadline.partial = partial;
    throw deadline;
  }
  assertWorkersSucceeded(workers, diagnostics.map(site => `${label}: ${site.file}: ${diagnosticName(site)}`));
  for (const run of results) { failures.push(...run.failures); passed.push(...run.passed); completed.push(...run.completed); }
  return { failures, passed, completed, elapsedMs: performance.now() - started, selections };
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
    && sites(run.failures) && sites(run.passed) && Array.isArray(run.completed) && run.completed.every(file => typeof file === "string")
    && typeof run.elapsedMs === "number" && Number.isFinite(run.elapsedMs);
}

/** Only a complete, nonempty passing file with confirmed owned cleanup can
 * become a checkpoint. Diagnostics, timeouts and filtered retries stay fresh. */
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

export async function touchedTests(root: string, baseRef: string, selected: readonly string[], options: { env?: NodeJS.ProcessEnv; log?: (line: string) => void; budgets?: TestBudgets } = {}) {
  const started = performance.now();
  const sandbox = recordGateSandbox(mkdtempSync(path.join(gateTemporaryRoot(), "delegatus-test-comparison-")));
  const log = options.log ?? console.log;
  const budget = cpuWaitBudget(options.env ?? process.env);
  const inherited = budget.env;
  const now = () => performance.now() - budget.elapsed();
  const comparisonDeadline = now() + COMPARISON_BUDGET_MS;
  const logTiming = () => {
    const wall = performance.now() - started, wait = budget.elapsed();
    log(`touched-tests: timing ${wall.toFixed(0)}ms wall; ${wait.toFixed(0)}ms CPU admission; ${Math.max(0, wall - wait).toFixed(0)}ms execution`);
  };
  const env = isolatedEnvironment(sandbox, inherited);
  const git = (...args: string[]) => command(["git", ...args], root, env);
  let verifyHeadReuse: (() => void) | undefined;
  try {
    const base = git("rev-parse", "--verify", `${baseRef}^{commit}`).trim();
    const headCommit = git("rev-parse", "--verify", "HEAD^{commit}").trim();
    log(`touched-tests: base commit ${base}`);
    log(`touched-tests: reviewed head commit ${headCommit} (head sample runs the working tree)`);
    const files = [...new Set(selected.map(file => path.relative(root, path.resolve(root, file))))].sort();
    if (!files.length) throw new Error("refusing an empty test list");
    for (const file of files) if (file.startsWith("../") || path.isAbsolute(file) || !/\.test\.[cm]?[jt]sx?$/.test(file) || file.includes(".browser.test.") || !statSync(path.join(root, file)).isFile()) throw new Error(`missing or invalid test path: ${file}`);
    const budgets = options.budgets ?? { fileMs: FILE_BUDGET_MS, runMs: comparisonPhaseBudgetMs(files.length) };
    const runOptions = { now, budgets, comparisonDeadline, log };
    // A single file already gets whole-step reuse after passing; partial
    // checkpoints cannot help it, so avoid another input traversal there.
    const cleanupIdentity = files.length > 1 ? serviceCleanupIdentity(root, env) : undefined;
    const checkpointEnvironment = cleanupIdentity ? headCheckpointEnvironment(root, sandbox, inherited) : undefined;
    const inputs = checkpointEnvironment ? gateInputSnapshot(root, base,
      [{ name: "touched tests", command: ["bun", "scripts/local-gate-tests.ts", "--base", base, ...files] }], checkpointEnvironment.env) : undefined;
    const initial = inputs?.snapshot();
    const headCache = initial ? headFileCache(root) : undefined;
    // A green file already ran to completion under its individual limit.
    // The aggregate execution allowance only controls how far this attempt gets.
    const headKey = (file: string) => fingerprint([5, initial?.key, checkpointEnvironment?.key, cleanupIdentity, files, budgets.fileMs, file]);
    const reused: TestRun[] = [], pending: string[] = [];
    for (const file of files) {
      const cached = headCache?.read(headKey(file));
      if (cached?.completed[0] === file) {
        reused.push(cached);
        log(`touched-tests: reused complete green head file ${file}; identical source, selection, toolchain and environment`);
      } else pending.push(file);
    }
    let inputsChanged = false;
    const sameHeadInputs = () => !inputsChanged && (serviceCleanupIdentity(root, env) === cleanupIdentity
      && headCheckpointEnvironment(root, sandbox, inherited)?.key === checkpointEnvironment?.key
      && inputs?.snapshot()?.key === initial?.key);
    if (reused.length) verifyHeadReuse = () => {
      if (!sameHeadInputs()) throw new Error("head checkpoint inputs changed during this run; fresh checks required");
    };
    const workers = comparisonFileWorkers(files, HEAD_FILE_WORKERS, sharesPortableRunner());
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
      freshHead = await runFiles(root, pending, sandbox, inherited, "head", { ...runOptions, workers, reserveFileBudget,
        onFile: headCache ? (run, cleanupConfirmed) => {
          if (!cleanupConfirmed || !isGreenHeadFile(run)) return;
          if (sameHeadInputs()) headCache.write(headKey(run.completed[0]!), run);
          else inputsChanged = true;
        } : undefined });
    } catch (error) {
      if (!(error instanceof BudgetExhausted) || !error.partial?.failures.length) throw error;
      // Completed failures still need base evidence. Judge what we can within
      // the comparison budget and keep the interrupted selection retryable.
      freshHead = error.partial;
      headDeadline = error;
    }
    const head: TestRun = { failures: freshHead.failures, passed: [...reused.flatMap(run => run.passed), ...freshHead.passed],
      completed: [...reused.flatMap(run => run.completed), ...freshHead.completed], elapsedMs: freshHead.elapsedMs };
    log(`touched-tests: head ${head.elapsedMs.toFixed(0)}ms`);
    if (!head.failures.length) {
      logTiming();
      log("touched-tests: green head; no baseline checkout or sample needed");
      return { ...compareTests({ failures: [], passed: [], completed: [], elapsedMs: 0 }, head), flaky: [] as FlakySite[] };
    }
    const baseFiles = new Set(git("ls-tree", "-r", "--name-only", "-z", base, "--", ...files).split("\0"));
    const failingFiles = files.filter(file => head.failures.some(site => site.file === file));
    const oldFiles = failingFiles.filter(file => baseFiles.has(file));
    const graph = dependencyGraph(root);
    const remote = oldFiles.length ? git("config", "--get", "remote.origin.url").trim() : "";
    const baselineStarted = performance.now();
    let checkout: string | undefined;
    const prepareBaseline = (confirmationDeadline = Infinity) => {
      if (checkout) return checkout;
      const setupStarted = performance.now();
      const target = path.join(sandbox, "baseline");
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
      execute(["git", "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", base], target);
      execute(["git", "config", "remote.origin.url", remote], target);
      const baseGraph = dependencyGraph(target);
      const sameGraph = graph.shareable && baseGraph.shareable && JSON.stringify(baseGraph.fingerprint) === JSON.stringify(graph.fingerprint);
      const sharedDependencies = sameGraph && existsSync(path.join(root, "node_modules"));
      if (sharedDependencies) symlinkSync(path.join(root, "node_modules"), path.join(target, "node_modules"), "dir");
      else if (existsSync(path.join(target, "bun.lock"))) execute([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], target);
      checkout = target;
      log(`touched-tests: baseline setup ${(performance.now() - setupStarted).toFixed(0)}ms (${sharedDependencies ? "shared dependencies" : "separate dependencies"})`);
      return target;
    };
    // Runner diagnostics require the whole file; assertions need only their
    // names. A missing base assertion remains absent during confirmation.
    const empty: TestRun = { failures: [], passed: [], completed: [], elapsedMs: 0 };
    // One bounded pool lets assertion samples progress while a full-file
    // diagnostic sample runs. Select the filter independently for each file.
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
        installed = installedFingerprint(root);
      }
    } catch { log("touched-tests: baseline reuse disabled: tool inputs could not be fingerprinted"); }
    const environment = environmentFingerprint(inherited);
    const context = [3, base, remote, Bun.version, process.platform, process.arch, fileFingerprint(process.execPath), graph.fingerprint, installed, tools, environment, budgets];
    const cacheKey = (file: string) => fingerprint([context, file,
      head.failures.some(site => site.file === file && site.kind === "error") ? "whole file"
        : testNameFilter(head.failures.filter(site => site.file === file).sort((a, b) => comparisonKey(a).localeCompare(comparisonKey(b))))]);
    const cached = new Map<string, TestRun>();
    // Local links can observe a changing directory outside the immutable base.
    if (graph.shareable && installed) for (const file of oldFiles) {
      const record = cache.read(cacheKey(file));
      if (record?.confirmed && record.run.completed.length === 1 && record.run.completed[0] === file
        && [...record.run.failures, ...record.run.passed].every(site => site.file === file)) {
        cached.set(file, record.run);
        log(`touched-tests: reused baseline for ${file} at ${base.slice(0, 12)}; matching base, filter, comparator and toolchain, skipped`);
      }
    }
    const freshFiles = oldFiles.filter(file => !cached.has(file));
    const fresh = freshFiles.length ? await runFiles(prepareBaseline(), freshFiles, sandbox, inherited, "baseline", { ...runOptions, sites: head.failures }) : empty;
    let unchangedTools = false;
    try {
      unchangedTools = !!installed && installedFingerprint(root) === installed && environmentFingerprint(inherited) === environment
        && fingerprint(gateToolFiles(toolRoot).map(file => [file, fileFingerprint(path.join(toolRoot, file))])) === fingerprint(tools);
    } catch { /* A changed or unreadable input cannot certify a new record. */ }
    if (graph.shareable && unchangedTools) for (const file of freshFiles) {
      const run: TestRun = { failures: fresh.failures.filter(site => site.file === file), passed: fresh.passed.filter(site => site.file === file),
        completed: fresh.completed.filter(done => done === file), elapsedMs: 0 };
      if (run.completed.length !== 1 || [...run.failures, ...run.passed].some(site => site.kind !== "test")) continue;
      const signature = fingerprint([run.failures.map(comparisonKey).sort(), run.passed.map(comparisonKey).sort(), run.completed]);
      const previous = cache.read(cacheKey(file));
      cache.write(cacheKey(file), { run, signature, confirmed: previous?.signature === signature });
    }
    const samples = [fresh, ...cached.values()];
    const baseline: TestRun = { failures: samples.flatMap(run => run.failures), passed: samples.flatMap(run => run.passed),
      completed: samples.flatMap(run => run.completed), elapsedMs: fresh.elapsedMs };
    log(`touched-tests: baseline run ${(performance.now() - baselineStarted).toFixed(0)}ms (tests ${baseline.elapsedMs.toFixed(0)}ms; ${oldFiles.length} failing file(s))`);
    log(`touched-tests: ${files.filter(file => !baseFiles.has(file)).length} new file(s), judged on head alone`);
    // A base file that did not finish certifies nothing, unless the head fails
    // to finish the same file with the same diagnostic: then the push changed
    // nothing there and the comparison below lists it as PRE-EXISTING.
    for (const site of baseline.failures) if (site.kind === "error" && site.name.startsWith(RUNNER_ERROR)) {
      const detail = diagnosticName(site).slice(RUNNER_ERROR.length);
      if (detail.includes("cause unavailable")) throw new Error(`baseline: ${site.file}: ${detail}`);
      const incompleteHeadAbort = head.failures.some(candidate => candidate.kind === "error" && candidate.file === site.file
        && candidate.name.startsWith(RUNNER_ERROR)) && !head.completed.includes(site.file);
      // Another incomplete runner abort is comparable by its concrete identity:
      // a mismatch remains NEW in compareTests. A between-tests diagnostic or a
      // completed head file cannot make this incomplete baseline usable.
      if (!incompleteHeadAbort) {
        const observedHead = head.failures.filter(candidate => candidate.file === site.file)
          .map(candidate => diagnosticName(candidate)).join("; ");
        throw new Error(`baseline: ${site.file}: incomplete runner has no matching incomplete head evidence: ${detail}`
          + (observedHead ? `; head evidence: ${observedHead}` : ""));
      }
      const observedHeadAssertions = head.failures.filter(candidate => candidate.kind === "test" && candidate.file === site.file);
      if (observedHeadAssertions.length) {
        throw new Error(`baseline: ${site.file}: incomplete runner cannot confirm candidate assertions: ${detail}; head evidence: `
          + observedHeadAssertions.map(diagnosticName).join("; "));
      }
    }
    const retryStarted = performance.now(), deadline = retryStarted - budget.elapsed() + FLAKY_BUDGET_MS;
    let reruns = 0, diagnosticReruns = 0;
    const comparison = await confirmFailures(baseline, head, async (side, sites) => {
      const fullFile = sites.some(site => site.kind === "error");
      if (side === "head") {
        if (fullFile) diagnosticReruns++;
        else reruns++;
      }
      const retryFiles = [...new Set(sites.map(site => site.file))].filter(file => side === "head" || baseFiles.has(file));
      if (!retryFiles.length) return { failures: [], passed: [], completed: [], elapsedMs: 0 };
      return await runFiles(side === "head" ? root : prepareBaseline(deadline), retryFiles, sandbox, inherited, `${side} rerun`, { ...runOptions, sites: fullFile ? undefined : sites, confirmationDeadline: deadline });
    });
    // The same teardown/hook error can be observed repeatedly under one
    // selector, or once under several selectors. Keep the maximum count within
    // each selector; matching already happened independently per selection.
    comparison.preexisting = collapseDiagnosticSelections(comparison.preexisting);
    // Observed intermittency cannot become a frozen baseline allowance.
    for (const file of new Set(comparison.flaky.map(site => site.file))) cache.remove(cacheKey(file));
    if (diagnosticReruns) log(`touched-tests: between-tests diagnostic retry: paired full-file selection (shared budget ${FLAKY_BUDGET_MS}ms)`);
    if (reruns) log(`touched-tests: flaky confirmation ${reruns} round${reruns === 1 ? "" : "s"} per side (maximum ${FLAKY_RERUNS}), ${(performance.now() - retryStarted).toFixed(0)}ms (shared budget ${FLAKY_BUDGET_MS}ms)`);
    for (const site of comparison.flaky) log(`FLAKY ${site.file}: ${site.suite ? `${site.suite} > ` : ""}${diagnosticName(site)} (base ${site.base.pass} pass/${site.base.fail} fail; head ${site.head.pass} pass/${site.head.fail} fail)`);
    for (const [label, sites] of [["NEW", comparison.introduced], ["PRE-EXISTING", comparison.preexisting], ["FIXED", comparison.fixed], ["REMOVED/SKIPPED", comparison.absent]] as const) {
      for (const site of sites) {
        const evidence = label === "PRE-EXISTING" ? " (base: FAIL; head: FAIL; non-blocking note)" : "";
        log(`${label} ${site.file}: ${site.suite ? `${site.suite} > ` : ""}${diagnosticName(site)}${label === "PRE-EXISTING" && site.kind === "error" ? " (the base run of this file is broken the same way)" : ""}${evidence}`);
        if (label === "PRE-EXISTING" && site.kind === "error") {
          const match = comparison.baseDiagnostics.find(other => key(other) === key(site));
          if (match) log(`  Base diagnostic ${site.file}: ${diagnosticName(match)}`);
        }
      }
    }
    logTiming();
    if (headDeadline && !comparison.introduced.length) throw headDeadline;
    log(`touched-tests: ${comparison.introduced.length} new failures, ${comparison.preexisting.length} pre-existing failures, ${comparison.fixed.length} fixed, ${comparison.absent.length} removed/skipped, ${comparison.flaky.length} flaky`);
    return comparison;
  } finally {
    budget.close();
    try { verifyHeadReuse?.(); } finally { releaseGateSandbox(sandbox); }
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const admitted = args[0] === "--admitted";
    if (admitted) args.shift();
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
