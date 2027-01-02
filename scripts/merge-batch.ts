import { publicationLanguageHints, publicationSummary, publicationTitle } from "../src/lib/forge/publicationLanguage";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, fsyncSync, existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync, renameSync, mkdirSync, rmSync, unlinkSync, lstatSync, rmdirSync, symlinkSync } from "node:fs";
import { openGateRecording, publishGateExit } from "./gate-wait";
import { GATE_CHECK_ROOT_ENV } from "../src/lib/runtime/gateCheckRecord";
import { cpuPriorityFromEnv } from "../src/lib/runtime/cpuPriority";
import { configuredGateLockDirectory } from "../src/lib/runtime/cpuAdmission";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BATCH_BRANCH_PREFIX, isMergeBatchHead, isMergeBatchRunBranch, mergeBatchTitle } from "../src/lib/forge/mergeBatchTitle";
import { recordWorktreeProvenance } from "../src/lib/pipelines/worktreeProvenance";
import type { GithubRunner } from "../src/lib/monitor/githubEvidence";
import { redactBounded } from "../src/lib/monitor/redact";
import { recordStageBatchGate, stageBatchGateRecorded } from "../src/lib/git/stageAttemptGuard";
import { compareTests, parseReport, testNameFilter, type TestRun, type TestSite } from "./local-gate-tests";
import { isolatedEnvironment } from "./local-gate";
import { batchTests, gatePlan, isBrowserTest, reviewedTestReader, selectTreeTests, type GatePlan, type TreeTestFile } from "./gate-plan";
import { isDeclaredRepository } from "../bin/forge-app-token.mjs";
import { isOwnerNoreplyAddress } from "../src/lib/git/forgeCommitAccount";

export { batchTests as touchedTests, isBrowserTest } from "./gate-plan";

// A between-test error, a runner disagreement and a file that produced no
// usable report are one file-level fault: their messages vary between runs,
// and native main's own fault in a file makes the candidate's pre-existing.
// Bun flattens nested describe names into the JUnit classname, so a nested
// `outer > inner` and a literal suite of the same text share it. The parser's
// suite ancestry tells them apart and numbers occurrences by it; every
// comparison, confirmation and attribution keys on that same ancestry.
const suiteIdentity = (site: TestSite) => site.suitePath ?? site.suite;
const testIdentity = (site: TestSite) => site.kind === "error" ? JSON.stringify([site.file, "<file fault>"])
  : JSON.stringify([site.file, suiteIdentity(site), site.name, site.occurrence ?? 0]);
const namesakeIdentity = (site: TestSite) => JSON.stringify([site.file, suiteIdentity(site), site.name]);
// A focused or confirmation report needs registration evidence before a
// passing namesake can clear a specific failure.
const observedIdentity = (site: TestSite) => site.ambiguous
  ? site.registrationIdentity && JSON.stringify([namesakeIdentity(site), site.registrationIdentity])
  : testIdentity(site);
const recordedIdentity = (site: TestSite) => observedIdentity(site)
  ?? JSON.stringify([testIdentity(site), site.registrationFingerprint, site.sourceLine]);
export const INCOMPLETE_FILE = "<incomplete file: no usable report>";
export const fileFault = (file: string, name: string): TestSite => ({ file, suite: "", name, kind: "error" });
/** A complete focused report without the requested case proves absence, even
 * when the full file aborts. Skipped and unreported cases prove nothing. */
type BatchTestRun = TestRun & { absent?: TestSite[]; registered?: TestSite[] };
const detectorSource = (corpus: false | Record<string, string>, file: string) =>
  corpus && Object.hasOwn(corpus, file) ? Buffer.from(corpus[file]!, "base64").toString("utf8") : undefined;

/** Failures matched on native main and its file faults are pre-existing.
 * When main cannot complete a file, use completed cases and cases proven
 * absent from main's registered inventory by a focused rerun (see `mainCases`). */
export function compareBatchTests(base: BatchTestRun, candidate: TestRun) {
  const baseCompleted = new Set(base.completed), candidateCompleted = new Set(candidate.completed);
  const hasCompletePair = (site: TestSite) => site.kind === "test" && baseCompleted.has(site.file) && candidateCompleted.has(site.file);
  // The shared matcher consumes complete-report failures in candidate order.
  const matched = compareTests(base, candidate).preexisting.filter(hasCompletePair);
  let nextMatch = 0;
  const failed = new Set(base.failures.filter(site => !site.ambiguous).map(testIdentity));
  const passed = new Set(base.passed.map(observedIdentity));
  const absent = new Set(base.absent?.map(recordedIdentity));
  const incomplete = new Set(base.failures.filter(site => site.name === INCOMPLETE_FILE).map(site => site.file));
  const result = { preExisting: [] as TestSite[], introduced: [] as TestSite[], uncompared: [] as TestSite[] };
  for (const site of candidate.failures) {
    if (hasCompletePair(site)) {
      if (matched[nextMatch] === site) {
        nextMatch++;
        result.preExisting.push(site);
      } else result.introduced.push(site);
      continue;
    }
    const observed = observedIdentity(site);
    if (!site.ambiguous && failed.has(testIdentity(site))) result.preExisting.push(site);
    else if (site.kind === "test" && incomplete.has(site.file) && !(observed && passed.has(observed)) && !absent.has(recordedIdentity(site))) result.uncompared.push(site);
    else result.introduced.push(site);
  }
  return result;
}

export const MAX_TEST_CONFIRMATIONS = 3;
export const MAX_TEST_CONFIRMATION_RUNS = MAX_TEST_CONFIRMATIONS * 2;
type TestObservation = { removed: number[]; outcome: "pass" | "fail" };
export type TestAttribution = {
  test: TestSite; prs: number[]; reason: string; confirmation: ("pass" | "fail")[]; removals: TestObservation[];
  /** Confirmation runs that reported no result for the case. They count as
   * neither a failure nor a pass. */
  unreported?: number;
};
export type BatchTestDecision = {
  preExisting: TestSite[]; intermittent: TestSite[]; attributed: TestAttribution[]; uncompared?: TestSite[];
  unattributed?: TestAttribution[];
  /** Retained when reading receipts written by the former stale-copy policy. */
  stale?: TestAttribution[];
};
export const UNATTRIBUTABLE_RULE = "rule: no removal clears it, so nothing narrows it to a PR";
/** Missing, skipped and unreported assertions are no observation at all:
 * they provide neither passing nor failing evidence. */
function observed(run: TestRun, test: TestSite): "pass" | "fail" | "unreported" {
  const identity = observedIdentity(test);
  if (!identity) return "unreported";
  if (run.failures.some(site => observedIdentity(site) === identity)) return "fail";
  if (test.kind === "error") return run.completed.includes(test.file) ? "pass" : "unreported";
  return run.passed.some(site => observedIdentity(site) === identity) ? "pass" : "unreported";
}
/** A removal that does not report the case did not clear it. */
const removalOutcome = (run: TestRun, test: TestSite): "pass" | "fail" => observed(run, test) === "pass" ? "pass" : "fail";
const addUnique = (sites: TestSite[], additions: TestSite[]) => {
  for (const site of additions) if (!sites.some(other => recordedIdentity(other) === recordedIdentity(site))) sites.push(site);
};
/** The parsed report's own registrations, with the ancestry and occurrence
 * numbering its failures and passes use. */
const registeredTests = (parsed: ReturnType<typeof parseReport>): TestSite[] =>
  [...parsed.failures.filter(site => site.kind === "test"), ...parsed.passed, ...parsed.skipped ?? []];

type ConfirmedFailure = { test: TestSite; confirmation: ("pass" | "fail")[]; unreported: number };
type AttributionOptions = {
  halve?: boolean;
  memberTests?: (sites: TestSite[]) => Promise<{ preExisting: TestSite[]; added: { test: TestSite; prs: number[] }[] }>;
  record?: (decision: BatchTestDecision) => void;
};
/** Both batch attribution and resolution publication use this comparison and
 * bounded confirmation against a fresh, native-main per-file sample. */
async function confirmBatchTests(base: BatchTestRun, candidate: TestRun,
  rerun: (files: string[]) => Promise<TestRun>, mainCases?: (sites: TestSite[]) => Promise<BatchTestRun>,
  record?: AttributionOptions["record"]
): Promise<{ decision: BatchTestDecision; confirmed: ConfirmedFailure[] }> {
  const probed = new Set<string>();
  const compare = async (run: TestRun) => {
    const sites = compareBatchTests(base, run).uncompared.filter(site => !probed.has(recordedIdentity(site)));
    if (!mainCases || !sites.length) return compareBatchTests(base, run);
    for (const site of sites) probed.add(recordedIdentity(site));
    const focused = await mainCases(sites);
    base = { ...base, failures: [...base.failures, ...focused.failures], passed: [...base.passed, ...focused.passed],
      absent: [...base.absent ?? [], ...focused.absent ?? []] };
    return compareBatchTests(base, run);
  };
  const comparison = await compare(candidate);
  const decision: BatchTestDecision = { preExisting: [], intermittent: [], attributed: [], uncompared: [] };
  addUnique(decision.preExisting, comparison.preExisting);
  addUnique(decision.uncompared!, comparison.uncompared);
  record?.(decision);
  const pending = new Map<string, ConfirmedFailure>(comparison.introduced.map(test => [recordedIdentity(test), { test, confirmation: [], unreported: 0 }]));
  const files = [...new Set(comparison.introduced.map(test => test.file))];
  if (!files.length) return { decision, confirmed: [] };
  // A late discovery can already have passed in an earlier candidate sample.
  const observations = [candidate];
  const hasPassed = (test: TestSite) => observations.some(run => observed(run, test) === "pass");
  for (let round = 0; round < MAX_TEST_CONFIRMATION_RUNS; round++) {
    const run = await rerun(files);
    observations.push(run);
    const discovered = await compare(run);
    addUnique(decision.preExisting, discovered.preExisting);
    addUnique(decision.uncompared!, discovered.uncompared);
    record?.(decision);
    for (const entry of pending.values()) {
      const outcome = observed(run, entry.test);
      if (outcome === "unreported") entry.unreported++;
      else entry.confirmation.push(outcome);
    }
    for (const test of discovered.introduced) {
      if (!pending.has(recordedIdentity(test))) pending.set(recordedIdentity(test), { test, confirmation: [], unreported: 0 });
    }
    if ([...pending.values()].every(entry => entry.confirmation.length >= MAX_TEST_CONFIRMATIONS)) break;
  }
  const unclassified = [...pending.values()].filter(entry => entry.confirmation.length < MAX_TEST_CONFIRMATIONS && !hasPassed(entry.test));
  if (unclassified.length) {
    throw new Error(`Candidate confirmation budget exhausted with unclassified failures: ${unclassified.map(({ test }) => `${test.file} > ${test.suite} > ${test.name}`).join("; ")}; batch not gated`);
  }
  const confirmed = [...pending.values()].filter(({ test }) => {
    if (hasPassed(test)) { decision.intermittent.push(test); return false; }
    return true;
  });
  record?.(decision);
  return { decision, confirmed };
}

/** Every red half must explain itself. An unobservable case or an
 * interaction is a refusal, even if a different half has a clear culprit. */
export async function halveMembers(prs: number[], probe: (kept: number[]) => Promise<"pass" | "fail">): Promise<number[]> {
  if (!prs.length) throw new Error("Cannot halve an empty batch");
  if (prs.length === 1) {
    if (await probe(prs) !== "fail") throw new Error("Singleton did not reproduce the failure");
    return prs;
  }
  const split = Math.ceil(prs.length / 2);
  const red: number[][] = [];
  for (const half of [prs.slice(0, split), prs.slice(split)]) if (await probe(half) === "fail") red.push(half);
  if (!red.length) throw new Error("Integration required: neither half reproduces the failure");
  const culprits: number[] = [];
  for (const half of red) culprits.push(...(half.length === 1 ? half : await halveMembers(half, probe)));
  return culprits;
}

function caseOutcome(run: TestRun, test: TestSite) {
  if (test.kind !== "test" || test.ambiguous || run.failures.some(site => site.file === test.file && site.kind === "error")) {
    throw new Error("Incomplete local test evidence for " + test.file);
  }
  const matches = (site: TestSite) => !site.ambiguous && testIdentity(site) === testIdentity(test)
    && JSON.stringify(site.suitePath) === JSON.stringify(test.suitePath);
  if (run.failures.some(matches)) return "fail";
  if (run.passed.some(matches)) return "pass";
  throw new Error("Probe did not report " + test.file + " > " + test.name);
}

/** Recorded results drive the decision; callbacks supply fresh file samples.
 * `without` receives the cases it must report even when the file aborts, and
 * `mainCases` runs only the named cases on native main for files main could
 * not complete, so their completed cases still name a culprit. */
export async function attributeBatchTests(base: BatchTestRun, candidate: TestRun, prs: number[],
  rerun: (files: string[]) => Promise<TestRun>, without: (removed: number[], files: string[], focus: TestSite[]) => Promise<TestRun>,
  mainCases?: (sites: TestSite[]) => Promise<BatchTestRun>, options: AttributionOptions = {}): Promise<BatchTestDecision> {
  const { decision, confirmed: failures } = await confirmBatchTests(base, candidate, rerun, mainCases, options.record);
  const confirmed = failures.map(entry => entry.test);
  if (!confirmed.length) return decision;
  // A removal or native inventory can itself refuse. Persist the confirmed
  // cases before awaiting either, so that refusal still has a full inventory.
  decision.unattributed = failures.map(({ test, confirmation, unreported }) => ({ test, confirmation, prs: [], reason: "attribution pending", removals: [],
    ...unreported ? { unreported } : {} }));
  options.record?.(decision);
  if (options.halve) {
    // Every confirmed case of a file is judged from the same detached subject
    // for a member set: one sample per set and file serves all of them, and
    // each case still records its own outcome. A repeat is a fresh subject.
    const samples = new Map<string, Promise<TestRun>>();
    const sample = (removed: number[], file: string, repeat: boolean) => {
      const key = JSON.stringify([file, [...removed].sort((a, b) => a - b), repeat]);
      let run = samples.get(key);
      if (!run) samples.set(key, run = without(removed, [file], confirmed.filter(test => test.file === file)));
      return run;
    };
    for (const entry of decision.unattributed) {
      const { test } = entry;
      const probe = async (kept: number[], repeat = false): Promise<"pass" | "fail"> => {
        const removed = prs.filter(pr => !kept.includes(pr));
        const outcome = caseOutcome(await sample(removed, test.file, repeat), test);
        entry.removals.push({ removed, outcome });
        options.record?.(decision);
        return outcome;
      };
      // One failing singleton is one observation. A culprit is assigned only
      // when a second, fresh subject with that member alone fails again.
      const reproduces = async (owners: number[]) => {
        for (const pr of owners) if (await probe([pr], true) !== "fail") return false;
        return true;
      };
      if (await probe([]) === "pass") {
        const culprits = await halveMembers(prs, probe);
        if (!await reproduces(culprits)) throw new Error("Culprit did not reproduce in a repeated sample: " + test.name);
        entry.prs = culprits;
        entry.reason = "isolated test regression";
      } else {
        const origin = await options.memberTests?.([test]);
        if (origin?.preExisting.length) { addUnique(decision.preExisting, [test]); continue; }
        const owners = origin?.added[0]?.prs;
        if (owners?.length !== 1 || await probe(owners) !== "fail" || !await reproduces(owners)) throw new Error("No clearing control for " + test.name);
        // The native control proved the case absent and this one patch
        // introduced it. The fixed detector alone fails even on bare main.
        entry.prs = owners;
        entry.reason = "member-specific: adds the failing test";
      }
      decision.attributed.push(entry);
    }
    delete decision.unattributed;
    options.record?.(decision);
    return decision;
  }
  const affected = [...new Set(confirmed.map(test => test.file))];
  const removals: { removed: number[]; run: TestRun }[] = [];
  for (const pr of prs) removals.push({ removed: [pr], run: await without([pr], affected, confirmed) });
  const evidence = new Map(confirmed.map(test => [recordedIdentity(test),
    removals.map((entry): TestObservation => ({ removed: entry.removed, outcome: removalOutcome(entry.run, test) }))]));
  const cleared = (test: TestSite) => evidence.get(recordedIdentity(test))!.some(entry => entry.outcome === "pass");
  // Several independent changes can keep the same assertion red after each
  // single removal. One all-removed sample serves every such failure; one that
  // clears there finds a minimal clearing removal set, retaining unrelated PRs.
  const uncleared = confirmed.filter(test => !cleared(test));
  const all = uncleared.length ? await without([...prs], [...new Set(uncleared.map(test => test.file))], uncleared) : undefined;
  const held = uncleared.filter(test => observed(all!, test) !== "pass");
  const origins = held.length && options.memberTests ? await options.memberTests(held) : { preExisting: [], added: [] };
  addUnique(decision.preExisting, origins.preExisting);
  for (const { test, confirmation } of failures) {
    const samples = evidence.get(recordedIdentity(test))!;
    if (held.includes(test)) {
      samples.push({ removed: [...prs], outcome: removalOutcome(all!, test) });
      const added = origins.added.find(entry => recordedIdentity(entry.test) === recordedIdentity(test));
      if (added?.prs.length && !origins.preExisting.some(site => recordedIdentity(site) === recordedIdentity(test))) {
        decision.attributed.push({ test, prs: added.prs, reason: "member-specific: adds the failing test", confirmation, removals: samples });
      }
      continue;
    }
    let responsible = samples.filter(entry => entry.outcome === "pass").map(entry => entry.removed[0]!);
    const reason = responsible.length === 1 ? "test regression" : "integration: needs both";
    if (!responsible.length) {
      responsible = [...prs];
      samples.push({ removed: [...responsible], outcome: removalOutcome(all!, test) });
      for (const pr of prs) {
        const removed = responsible.filter(number => number !== pr);
        const outcome = removalOutcome(await without(removed, [test.file], [test]), test);
        samples.push({ removed, outcome });
        if (outcome === "pass") responsible = removed;
      }
    }
    decision.attributed.push({ test, prs: responsible, reason, confirmation, removals: samples });
  }
  const unresolved = held.filter(test => ![...decision.preExisting, ...decision.attributed.map(entry => entry.test)]
    .some(site => recordedIdentity(site) === recordedIdentity(test)));
  if (unresolved.length) decision.unattributed = failures.filter(entry => unresolved.includes(entry.test))
    .map(({ test, confirmation }) => ({ test, confirmation, prs: [], reason: UNATTRIBUTABLE_RULE, removals: evidence.get(recordedIdentity(test))! }));
  else delete decision.unattributed;
  options.record?.(decision);
  if (unresolved.length) {
    throw new Error(`Cannot establish attribution for ${unresolved.map(site => `${site.file} > ${site.suite} > ${site.name}`).join("; ")}; detectors retained; batch not gated (${UNATTRIBUTABLE_RULE})`);
  }
  return decision;
}

export type ReviewedPr = { number: number; reviewed: string };
export type Candidate = { main: string; prs: { number: number; head: string }[] };
export function candidateOf(state: Pick<RunState, "base" | "rows">): Candidate {
  return { main: state.base, prs: state.rows.filter(row => row.status === "clean").map(row => ({ number: row.number, head: row.head })) };
}
const sameCandidate = (a: Candidate, b: Candidate) => JSON.stringify(a) === JSON.stringify(b);
type Detector = { source: string; pr?: number; corpus: Record<string, string> };
type NotApplicable = { source: string; file: string; reason: string };
type AttributionRecord = TestAttribution & { diagnostic?: string; candidate: Candidate; source: string; stale?: true };
type HostedAttribution = { candidate: Candidate; tip: string; check: string; prs: number[]; source: "reviewed head" | "privacy diagnostic" };
type Membership = { number: number; head: string; patch: string }[];
const membershipOf = (state: RunState): Membership => state.rows.filter(row => row.status === "clean")
  .map(({ number, head, patch }) => ({ number, head, patch }));
const sameMembership = (a: Membership | undefined, b: Membership) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);
type Validation = { candidate: Candidate; tip: string; members?: Membership; carried?: { main: string; tip: string; at: string }[];
  decisions: BatchTestDecision[]; notApplicable: NotApplicable[]; adapted?: NotApplicable[] };

export function parseReviewedPrs(input: string): ReviewedPr[] {
  const seen = new Set<number>();
  return input.split(",").map((item) => {
    const match = /^\s*([1-9]\d*)@([a-f0-9]{7,40})\s*$/.exec(item);
    if (!match || !Number.isSafeInteger(Number(match[1])) || seen.has(Number(match[1]))) {
      throw new Error("Expected unique N@reviewedSha pairs (7–40 lowercase hexadecimal characters)");
    }
    const number = Number(match[1]);
    seen.add(number);
    return { number, reviewed: match[2]! };
  });
}

type Credit = { name: string; email: string; message: string };
function machineEmail(email: string): boolean {
  return /^(?:noreply|no-reply)@[a-z0-9.-]+$/i.test(email)
    && !/@(?:users\.noreply\.github\.com|github\.com)$/i.test(email);
}

export function batchIdentityEmailAllowed(email: string, stageReceipt?: string): boolean {
  return machineEmail(email) || (!!stageReceipt && isOwnerNoreplyAddress(email));
}

export function verifyBatchIdentity(cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  const stageReceipt = env.LLV_STAGE_GIT_RECEIPT;
  for (const kind of ["AUTHOR", "COMMITTER"]) {
    const identity = git(cwd, ["var", `GIT_${kind}_IDENT`], undefined, env);
    const email = /<([^<>]+)>/.exec(identity)?.[1];
    if (!email || !batchIdentityEmailAllowed(email, stageReceipt)) {
      throw new Error("Batch commits require a machine noreply identity or the verified stage owner's GitHub noreply identity");
    }
  }
}

/** A closing keyword and the issue it names, in every form GitHub acts on. */
const CLOSING_REFERENCE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+((?:https:\/\/github\.com\/)?(?:([\w.-]+\/[\w.-]+)(?:#|\/issues\/)|#|GH-)([1-9]\d*))\b/gi;

/** GitHub also closes issues from commit messages on main. A commit is fixed
 * when the batch is built, so only the batch PR body, which follows its
 * members until the merge, carries closing references. */
export function batchMessage(number: number, title: string, body: string, authors: Credit[]): string {
  const trailers = new Set<string>();
  for (const author of authors) {
    if (machineEmail(author.email)) {
      if (/[\r\n<>]/.test(author.name)) throw new Error("Invalid machine display name");
      trailers.add(`Co-Authored-By: ${author.name} <${author.email}>`);
    }
    for (const line of author.message.split("\n")) {
      if (!/^(?:Co-Authored-By|Signed-Off-By):/i.test(line)) continue;
      const match = /^(Co-Authored-By|Signed-Off-By):\s*([^<>\r\n]+)\s+<([^<>\s]+)>\s*$/i.exec(line);
      if (!match || !machineEmail(match[3]!)) throw new Error("Non-machine attribution trailer refused");
      const kind = /^signed-off-by$/i.test(match[1]!) ? "Signed-Off-By" : "Co-Authored-By";
      trailers.add(`${kind}: ${match[2]!.trim()} <${match[3]}>`);
    }
  }
  // PR prose also goes through the privacy gate before publication.
  if (/\r|\n/.test(title) || /^Co-Authored-By:/im.test(body)) throw new Error("Invalid PR summary or attribution");
  const source = body.trim().split(/\n\s*\n/)[0]!;
  const summary = (publicationLanguageHints("body", source).length ? publicationSummary(source) : source).slice(0, 600);
  const mention = (text: string) => text.replace(CLOSING_REFERENCE, "refs $1");
  return [`${mention(publicationTitle(title, body))} (#${number})`, ...(summary ? [mention(summary)] : []), ...(trailers.size ? [[...trailers].sort().join("\n")] : [])].join("\n\n") + "\n";
}

type BatchCommit = { number: number; commit: string; paths: string[] };
const privacyFindingClass = "(?:configuration_error|credential|email_address|home_path|inspection_error|known_value|media_live_source|private_network|provenance_invalid|provenance_missing|resource_identifier|tool_unavailable|transcript_content|unsafe_path)";
export function noticePrs(log: string, commits: BatchCommit[], lineOwner?: (path: string, line: number) => string | undefined): number[] {
  // Accept only the privacy gate's complete, known notice shapes. Parsing
  // arbitrary log lines lets a filename containing a newline forge blame.
  const lines = log.split("\n").map((line) => {
    const envelope = /^[^\t\r\n]+\t[^\t\r\n]+\t\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}) +(.*)$/.exec(line);
    return envelope?.[1] ?? line;
  });
  const commitNotices = lines.filter((line) => new RegExp(
    `^(?:commit_message: [a-f0-9]{12} message (?:unreadable|${privacyFindingClass}(?:, ${privacyFindingClass})*)`
      + `|merge_boundary: [a-f0-9]{12} (?:author|committer) identity composes an attributable Co-Authored-By trailer \\(address withheld\\))$`,
  ).test(line));
  const fileNotices = lines.filter((line) => new RegExp(
    `^file-sha256:[a-f0-9]{64}(?::\\d+)? ${privacyFindingClass}$`,
  ).test(line));
  const notices = [...commitNotices, ...fileNotices];
  const hashes = new Set(commitNotices.flatMap((line) => {
    const match = /^(?:commit_message|merge_boundary): ([a-f0-9]{12}) /.exec(line);
    return match ? [match[1]!] : [];
  }));
  const attributed = new Set(commits.filter((entry) => [...hashes].some((hash) => entry.commit.startsWith(hash)))
    .map((entry) => entry.number));
  const pathsByDigest = new Map<string, string[]>();
  for (const entry of commits) for (const path of entry.paths) {
    const digest = createHash("sha256").update(path).digest("hex");
    pathsByDigest.set(digest, [...(pathsByDigest.get(digest) ?? []), path]);
  }
  for (const line of notices) {
    const diagnostic = /^file-sha256:([a-f0-9]{64}):(\d+) ([a-z_]+)$/.exec(line);
    const pathNotice = /^file-sha256:([a-f0-9]{64}) ([a-z_]+)$/.exec(line);
    const fileNotice = diagnostic ?? pathNotice;
    if (fileNotice) {
      const paths = pathsByDigest.get(fileNotice[1]!) ?? [];
      if (diagnostic && lineOwner) {
        const owners = new Set(paths.map((path) => lineOwner(path, Number(diagnostic[2]))).filter((owner): owner is string => Boolean(owner)));
        for (const owner of owners) {
          const row = commits.find((entry) => entry.commit === owner);
          if (row) attributed.add(row.number);
        }
      } else if (!diagnostic && paths.length === 1) {
        const writers = commits.filter((entry) => entry.paths.includes(paths[0]!));
        if (writers.length === 1) attributed.add(writers[0]!.number);
      }
      continue;
    }
  }
  return [...attributed];
}

type Check = { name?: string; context?: string; status?: string; conclusion?: string; state?: string; detailsUrl?: string;
  app?: { id?: number | string | null; databaseId?: number | null } | null; app_id?: number | null };
type RequiredCheck = string | { context: string; app_id?: number | null };
const requiredName = (check: RequiredCheck) => typeof check === "string" ? check : check.context;
const requiredApp = (check: RequiredCheck) => typeof check === "string" ? undefined : check.app_id ?? undefined;
// `app.id` in GitHub's GraphQL rollup is the opaque node ID. Branch
// protection's app_id is the numeric integration/database ID, exposed as
// `databaseId` on the App object. Keep numeric REST-shaped fixtures supported.
const checkApp = (check: Check) => check.app?.databaseId
  ?? (typeof check.app?.id === "number" ? check.app.id : undefined)
  ?? check.app_id ?? undefined;
const matchesRequired = (required: RequiredCheck, check: Check) => (check.name ?? check.context) === requiredName(required)
  && (requiredApp(required) === undefined || checkApp(check) === requiredApp(required));
export function requiredVerdict(required: RequiredCheck[], checks: Check[]): "green" | "red" | "pending" {
  if (!required.length) throw new Error("Required checks could not be established");
  let pending = false;
  for (const name of required) {
    const matches = checks.filter((check) => matchesRequired(name, check));
    if (!matches.length) pending = true;
    for (const check of matches) {
      const result = (check.conclusion ?? check.state)?.toUpperCase();
      const complete = check.name === undefined || check.status?.toUpperCase() === "COMPLETED";
      if (complete && ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(result ?? "")) return "red";
      if (!complete || !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(result ?? "")) pending = true;
    }
  }
  return pending ? "pending" : "green";
}

export const MAX_MAIN_REFRESHES = 3;
export const MAX_REQUIRED_CHECK_POLLS = 240;
export function nextRefresh(count: number): number {
  if (count >= MAX_MAIN_REFRESHES) throw new Error("Membership revalidation required more than three times");
  return count + 1;
}

export function git(cwd: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync("git", args, { cwd, input, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }).trimEnd();
  } catch (error) {
    // Callers read the exit status; the report names the command.
    throw Object.assign(error as Error, { gitArgs: args });
  }
}

/** What the operator reads when a command stops: the failing command's own
 * words, its cause, and nothing that names an account, a secret or a home. */
export function failureReport(error: unknown, command: string): string {
  // Each part is redacted alone: a home path hides the rest of its line. A
  // remote URL can carry its credential as user information.
  const safe = (text: unknown) => redactBounded(String(text ?? "").replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@"), 8_000);
  const describe = (failure: unknown): string => {
    if (!(failure instanceof Error)) return safe(failure);
    const child = failure as Error & { gitArgs?: string[]; status?: number | null; signal?: string | null; stdout?: unknown; stderr?: unknown };
    const own = "stdout" in failure
      ? `${child.gitArgs ? `git ${child.gitArgs.map(safe).join(" ")}` : "Child command"} failed (${child.signal ? `signal ${child.signal}` : `exit ${child.status ?? "unknown"}`}): `
        + ([safe(child.stderr), safe(child.stdout)].filter(Boolean).join("\n") || "no output")
      : safe(failure.message);
    return failure.cause === undefined ? own : `${own}\nCause: ${describe(failure.cause)}`;
  };
  return `${describe(error)}\n`
    + (error instanceof Error && "stdout" in error ? `Next step: the run state is kept. Clear the cause above, then run ${command} again.\n` : "");
}

export function patchId(cwd: string, base: string, head: string): string {
  return git(cwd, ["patch-id", "--stable"], git(cwd, ["diff", "--binary", "-U0", base, head, "--"]) + "\n").split(" ")[0]!;
}

type PrView = {
  number: number; title: string; body: string; state: string; isDraft: boolean;
  baseRefName: string; headRefOid: string; headRefName: string;
  /** `repository` is absent only in run state saved before it was recorded. */
  closingIssuesReferences: { repository?: string; number: number }[];
  headRepository: { name: string } | null;
  reviewDecision?: string | null;
};
export type BatchRow = ReviewedPr & {
  head: string; reviewBase: string; view: PrView; patch: string; status: "clean" | "deferred" | "culprit" | "head-moved" | "merged" | "needs-review";
  commit: string; paths: string[]; detail: string; resolution?: string;
  culpritSource?: "local bisection" | "commit attribution" | "required check" | "human review";
  resolutionTests?: { main: string; tip: string; files: string[]; decision: BatchTestDecision; confirmed: ConfirmedFailure[] };
};
export type Gate = { id: string; args: string[]; report?: boolean; filter?: string[] };
export type RunState = {
  version: 3; repo: string; work: string; branch: string; base: string; tip: string;
  rows: BatchRow[]; gated: Validation | null; batch: { number: number; url: string } | null;
  published: string | null; refreshes: number; landed: boolean; gates: Gate[];
  selected?: Selection;
  handoffs?: Handoff[];
  resolving?: { number: number; work: string; main: string };
  building?: true;
  mergeIntent?: string;
  landingIncident?: string;
  /** Full browser campaigns are opt-in (`gate --local --browser`); review ran them per PR. */
  browser?: boolean;
  attributionLog: AttributionRecord[];
  hostedAttribution?: HostedAttribution[];
  /** Durable across CLI restarts; every land iteration spends one poll. */
  landPolls?: number;
  revalidationExhausted?: true;
  validationHistory?: Pick<Validation, "candidate" | "tip" | "members" | "carried">[];
  testInventories?: { candidate: Candidate; baseline: BatchTestRun; decisions: BatchTestDecision[]; refusal?: string }[];
  /** Hosted runs on member lanes cancelled once the batch carrying them was pushed. */
  laneRunCancellations?: LaneRunCancellation[];
};
export type LaneRunCancellation = { tip: string; at: string; lanes: { number: number; head: string; cancelled: number[]; notCancelled: number[]; unread?: true }[] };
export type WorkflowRun = { id?: unknown; status?: unknown; path?: unknown; head_sha?: unknown; head_branch?: unknown };

/** States in which a workflow run still holds or waits for a runner. */
const ACTIVE_RUN_STATES = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
/** The merge boundary's own checks keep running on a lane: the merger re-reads
 * a member's required checks at every republication, and a cancelled privacy
 * run would read as red there. */
export const LANE_RUNS_KEPT = new Set([".github/workflows/privacy-publication.yml", ".github/workflows/privacy-tracker-audit.yml"]);

/** The runs a published batch makes redundant: still active, on the member's
 * own branch, for exactly the head the batch carries, from a workflow other
 * than the privacy checks. A run whose workflow cannot be named is kept. */
export function laneRunsToCancel(runs: readonly WorkflowRun[], lane: { branch: string; head: string }): number[] {
  const ids = runs.filter(run => typeof run.id === "number" && Number.isSafeInteger(run.id) && run.id > 0
    && run.head_branch === lane.branch && run.head_sha === lane.head
    && typeof run.status === "string" && ACTIVE_RUN_STATES.has(run.status)
    && typeof run.path === "string" && run.path.startsWith(".github/workflows/")
    && !LANE_RUNS_KEPT.has(run.path.replace(/@.*$/, ""))).map(run => run.id as number);
  return [...new Set(ids)];
}
export type CommandResult = { code: number; output: string; report?: string };
export type CommandRunner = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<CommandResult>;

const TEMPORARY_GATE_FAILURE = 75;
class GateUnavailable extends Error {}

/** Exit 75 means the gate never reached a verdict (a busy privacy slot, a
 * refused heavy admission, a lost remote run). It is retryable evidence about
 * the machine and never evidence against a batch member. */
function gateVerdict(gate: string, outcome: CommandResult): CommandResult {
  if (outcome.code !== TEMPORARY_GATE_FAILURE) return outcome;
  const reason = redactBounded(outcome.output, 4_000) || "The runner returned no verdict.";
  throw new GateUnavailable(`${gate} gate temporarily unavailable (exit ${outcome.code}, retryable). ${reason}`);
}

function gateCannotRun(gate: Gate, result: CommandResult): boolean {
  return result.code !== 0 && (gate.id === "dependencies"
    || (gate.id === "tsc" && (![1, 2].includes(result.code) || !/error TS\d+:/.test(result.output))));
}

export const commandRunner: CommandRunner = (cwd, args, env = process.env) => new Promise((done, reject) => {
  const child = spawn(args[0]!, args.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", stdout = "";
  const append = (current: string, chunk: Buffer) => (current + chunk.toString()).slice(-1024 * 1024);
  // Keep the combined log for failures and gates. A gh warning can split
  // even a single URL or JSON document across stdout chunks.
  const github = args[0] === "gh";
  child.stdout.on("data", chunk => {
    output = append(output, chunk);
    if (github) stdout = append(stdout, chunk);
  });
  child.stderr.on("data", chunk => { output = append(output, chunk); });
  child.on("error", reject);
  child.on("close", code => done({ code: code ?? 1, output: github && code === 0 ? stdout : output }));
});

/** Every gate command runs inside one machine-wide slot, CPU-pressure
 * admission and its own scope (docs/design/cpu-placement.md), never inside the
 * merger agent's scope. The copy beside this script is used, so a bisect
 * subject or a trusted base checkout cannot swap it. */
export const GATE_SLOT = join(import.meta.dir, "gate-slot.sh");
/** Test processes reach no live Viewer: port 9 (discard) is closed. */
const CLOSED_VIEWER_CONTROL_URL = "http://127.0.0.1:9";

function batchCommands(plan: GatePlan): Gate[] {
  return plan.checks.flatMap(({ step }) =>
    ["reviewed detectors", "test attribution"].includes(step.name) ? [] : [{ id: step.name, args: [...step.command] }]);
}
export function localGateCommands(cwd: string, base: string, browser = false): Gate[] {
  return batchCommands(gatePlan(cwd, { profile: "batch", base, browser }));
}

function testEnvironment(stateDir: string): NodeJS.ProcessEnv {
  const env = isolatedEnvironment(stateDir, process.env);
  for (const key of ["LLV_SPAWN_CAPABILITY", "LLV_STRUCTURED_HOST", "LLV_VIEWER_CONTROL_TOKEN", "LLV_VIEWER_DEPLOY_TARGET", "LLV_VIEWER_PORT"]) delete env[key];
  env.LLV_VIEWER_CONTROL_URL = CLOSED_VIEWER_CONTROL_URL;
  return env;
}

function prepareCorpusPath(cwd: string, path: string, createdDirectories: string[]): string {
  const segments = path.split(/[\\/]/);
  if (path.startsWith("/") || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Unsafe regression test path in batch gate");
  }
  let current = cwd;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const final = index === segments.length - 1;
    try {
      const metadata = lstatSync(current);
      if (metadata.isSymbolicLink() || (final ? !metadata.isFile() : !metadata.isDirectory())) {
        throw new Error("Regression test path changed type during bisect");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (final) continue;
      mkdirSync(current);
      createdDirectories.push(current);
    }
  }
  return current;
}

function batchReference(repository: string, url: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  const number = Number(match?.[2]);
  if (match?.[1]?.toLowerCase() !== repository.toLowerCase() || !Number.isSafeInteger(number)) {
    throw new Error("Invalid batch PR URL");
  }
  return { number, url: `https://github.com/${repository}/pull/${number}` };
}

const PR_FIELDS = "number,title,body,state,isDraft,baseRefName,headRefOid,headRefName,headRepository,reviewDecision";

/** The lines of a batch PR body GitHub could close an issue from. */
function closingLines(body: string | undefined): string {
  return (body ?? "").split(/\r?\n/).map(line => line.trim())
    .filter(line => /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/i.test(line)).join("\n");
}

const BATCH_FIELDS = "number,url,body,state,baseRefName,headRefName,headRefOid,mergeStateStatus,statusCheckRollup,mergeCommit,reviewDecision";

type LandingPull = Pick<PrView, "number" | "state" | "baseRefName" | "headRefName" | "headRefOid" | "isDraft">;
type LandingSnapshot = {
  main: string;
  batch: LandingPull & { body?: string; mergeCommit: { oid: string } | null };
  members: { reviewed: BatchRow; current: LandingPull }[];
};

class MergeRefused extends Error {}

/** Mirrors the engine's human-review rule without importing its state graph.
 * The paginated endpoint emits reviews in chronological order. */
function reviewVotes(decision: unknown, raw: string, head?: string) {
  const latest = new Map<string, { state: string; bot: boolean; approved: boolean }>();
  for (const [index, line] of raw.split("\n").filter(line => line.trim()).entries()) {
    let entry: unknown;
    try { entry = JSON.parse(line); }
    catch { throw new Error("Unreadable review response; nothing merged"); }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid review response; nothing merged");
    const review = entry as { reviewer?: unknown; isBot?: unknown; state?: unknown; commit_id?: unknown };
    if (typeof review.state !== "string" || !["CHANGES_REQUESTED", "APPROVED", "DISMISSED", "COMMENTED", "PENDING"].includes(review.state)) {
      throw new Error("Invalid review state; nothing merged");
    }
    if (["COMMENTED", "PENDING"].includes(review.state)) continue;
    const reviewer = typeof review.reviewer === "string" && review.reviewer ? review.reviewer.toLowerCase() : null;
    latest.set(reviewer ?? `unknown:${index}`, { state: review.state, approved: !!reviewer && review.isBot === false && !!head && review.commit_id === head && review.state === "APPROVED",
      bot: review.isBot === true || reviewer?.endsWith("[bot]") === true });
  }
  const requests = [...latest.values()].filter(review => review.state === "CHANGES_REQUESTED");
  return { blocked: requests.some(review => !review.bot) || (decision === "CHANGES_REQUESTED" && !requests.some(review => review.bot)),
    approved: [...latest.values()].some(review => !review.bot && review.approved) };
}

// Private projection of the seat's project-scoped reads. An explicit empty
// owner differs from a missing lookup. Never infer a review from queue state.
type LaneAttempt = { state: string; verdict: string | null; provenance?: string | null };
type MergeHolder = NonNullable<import("../src/lib/pipelines/types").Pipeline["mergeHeldBy"]>;
type Lane = {
  mergeHeldBy?: MergeHolder;
  id: string; ownerId: string; repository: string; number: number; branch: string;
  state?: string; lastPassedCommit?: string;
  // Only an explicit null certifies that the graph defines no review stage.
  review?: LaneAttempt & { reviewHeadSha?: string | null; stageId?: string; n?: number; budgetSpent?: boolean; fixStageId?: string } | null;
  producer?: LaneAttempt & { stageId: string; activatedBy?: { stageId: string; attempt: number; edge: string; budgetSpent?: boolean } | null };
};

function laneCoversHead(lane: Lane, head: string): boolean {
  const { review, producer } = lane;
  if (review?.state === "passed") return review.verdict === "pass" && (review.reviewHeadSha ?? review.provenance) === head;
  if (lane.state !== "completed" || lane.lastPassedCommit !== head || producer?.state !== "passed"
    || producer.verdict !== "pass" || producer.provenance !== head || !producer.stageId) return false;
  if (review === null) return true;
  // The controller marks both ends of the last fail edge. A fix from an
  // earlier round cannot qualify the latest failed review.
  const activation = producer.activatedBy;
  return review?.state === "failed" && review.verdict === "fail" && review.budgetSpent === true
    && review.fixStageId === producer.stageId && activation?.edge === "fail" && activation.budgetSpent === true
    && !!review.stageId && activation.stageId === review.stageId && Number.isSafeInteger(review.n) && activation.attempt === review.n;
}

export type LaneSnapshot = { repository: string; pulls: Record<number, { held: boolean; mergeHeldBy: MergeHolder | null; owner: Lane | null }> };

/** The stage launch pins the serving instance's SQLite database even when
 * the shell's own LLV_STATE_DIR is an empty sandbox. Independent mergers
 * can supply the same installation binding as the publication gate. */
function liveBatchHolds(repository: string, numbers: number[]): Set<number> {
  if (!numbers.length) return new Set();
  if (!numbers.every(number => Number.isSafeInteger(number) && number > 0)) throw new Error("Invalid or changing open PR list");
  const database = cpuPriorityFromEnv().database;
  const managed = process.env.LLV_STAGE_GIT_RECEIPT || process.env.LLV_SPAWN_CAPABILITY;
  const directory = database ? dirname(database) : process.env.LLV_GATE_STATE_DIR ?? (managed ? undefined : process.env.LLV_STATE_DIR);
  if (!directory || !isAbsolute(directory) || (database && basename(database) !== "state.sqlite")) {
    throw new Error("Missing live merge hold authority");
  }
  try {
    const raw = execFileSync(process.execPath, [join(import.meta.dir, "merge-batch-holds.ts"), repository, ...numbers.map(String)], {
      env: { ...process.env, DELEGATUS_STATE_DIR: undefined, LLV_STATE_OWNER: "tool", LLV_STATE_DIR: directory },
      encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
    });
    const result: unknown = JSON.parse(raw);
    if (Array.isArray(result) && result.every(number => numbers.includes(number))) return new Set(result);
  } catch { /* No verified answer, no forge write. */ }
  throw new Error("Cannot verify live merge holds");
}

function batchHold(snapshot: LaneSnapshot, number: number): string | null {
  const evidence = snapshot.pulls[number];
  if (typeof evidence?.held !== "boolean" || evidence.owner === undefined) throw new Error("Missing lane lookup for #" + number);
  if (evidence.held) return "live merge or refresh";
  if (evidence.owner?.mergeHeldBy || evidence.mergeHeldBy) return "merge held";
  // A snapshot predating explicit holds cannot attest to a predecessor's release.
  if (evidence.mergeHeldBy !== null) throw new Error("Missing merge hold lookup for #" + number);
  return null;
}
type Picked = { number: number; head: string; branch: string; source: "lane" | "approval"; lane?: string };
type Handoff = { diagnostic?: string; number: number; head: string; lane?: string; action: "integration" | "fix"; reason: string };
export type Selection = {
  repository: string; main: string; scope?: string; candidates: Picked[]; pairs: number; conflicts: [number, number][];
  chosen: ReviewedPr[]; excluded: { number: number; reason: string }[]; integration: Handoff[];
};

/** The merged tree, or null on a conflict. Other Git errors propagate. */
function mergeTree(repo: string, left: string, right: string, base?: string): string | null {
  try {
    return git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages",
      ...base ? ["--merge-base=" + base] : [], left, right]).split("\n")[0]!;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
}
const conflicts = (repo: string, left: string, right: string, base?: string) => mergeTree(repo, left, right, base) === null;

// Selection compares results, never raw heads: a PR whose branch started
// before main reverted a line another PR changes still applies cleanly to
// current main. Each main-clean merge becomes an unreferenced commit whose
// only parent is the pinned main, so every pair merges against that main.
const SELECTION_PROBE_ENV = { GIT_AUTHOR_NAME: "merge-batch selection", GIT_AUTHOR_EMAIL: "noreply@invalid",
  GIT_COMMITTER_NAME: "merge-batch selection", GIT_COMMITTER_EMAIL: "noreply@invalid",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z" };
function mainResult(repo: string, main: string, head: string): string | null {
  const tree = mergeTree(repo, main, head);
  return tree === null ? null
    : git(repo, ["commit-tree", tree, "-p", main, "-m", "merge-batch selection probe"], undefined, { ...process.env, ...SELECTION_PROBE_ENV });
}

function validationMatches(state: RunState): boolean {
  const receipt = state.gated;
  if (!receipt || receipt.decisions.some(decision => decision.uncompared?.length)
    || !sameMembership(receipt.members, membershipOf(state))) return false;
  const latest = receipt.carried?.at(-1) ?? { main: receipt.candidate.main, tip: receipt.tip };
  return latest.main === state.base && latest.tip === state.tip
    && sameCandidate(receipt.candidate, { main: receipt.candidate.main, prs: candidateOf(state).prs });
}

export class MergeBatch {
  readonly gh: GithubRunner;
  constructor(readonly repo: string, readonly stateFile: string, readonly run: CommandRunner = commandRunner, gh?: GithubRunner,
    readonly sleep: () => Promise<void> = () => new Promise((done) => setTimeout(done, 10_000)),
    readonly now: () => string = () => new Date().toISOString()) {
    this.gh = gh ?? (async (args) => {
      const result = await this.run(repo, ["gh", ...args]);
      if (result.code && args.includes("--include")) {
        const status = /^HTTP\/\d+(?:\.\d+)? (403|404|405|409|422)\b/.exec(result.output)?.[1];
        const reason = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(result.output)?.[1];
        if (status) throw new MergeRefused(`GitHub refused the merge (HTTP ${status})${reason ? `: ${redactBounded(reason, 500)}` : ""}`);
      }
      if (result.code) throw new Error(`GitHub command failed; no merge verdict can be established. gh ${args.slice(0, 2).join(" ")} (exit ${result.code}): ${redactBounded(result.output, 2_000) || "no output"}\nThe run state is kept. Clear this cause, then run the same command again.`);
      return result.output.trim();
    });
  }

  private queue: Promise<unknown> = Promise.resolve();
  /** Heavy commands run one at a time: concurrent installs, type checks and
   * test files twice exhausted a merger's memory cap. */
  private gateRun(cwd: string, gate: string, args: string[], env: NodeJS.ProcessEnv): Promise<CommandResult> {
    const result = this.queue.then(async () => {
      configuredGateLockDirectory(env.LLV_GATE_LOCK_DIR);
      return gateVerdict(gate, await this.run(cwd, ["/bin/bash", GATE_SLOT, ...args], env));
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  read(): RunState {
    const state = JSON.parse(readFileSync(this.stateFile, "utf8")) as RunState;
    if (state.version !== 3 || realpathSync(state.repo) !== realpathSync(this.repo)
      || !isMergeBatchRunBranch(state.branch)
      || git(state.work, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) !== git(this.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) {
      throw new Error("Batch state does not belong to this repository");
    }
    return state;
  }

  save(state: RunState): void {
    const temporary = `${this.stateFile}.${randomUUID()}`;
    writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(temporary, this.stateFile);
  }

  private assertTip(state: RunState): void {
    if (git(state.work, ["symbolic-ref", "--short", "HEAD"]) !== state.branch
      || git(state.work, ["rev-parse", "HEAD"]) !== state.tip
      || git(state.work, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("Batch worktree changed outside this run");
  }

  private assertCandidate(state: RunState): void {
    this.assertTip(state);
    if (state.building || !state.rows.length) throw new Error("Batch build did not complete; rebuild required");
    const commits = git(state.work, ["rev-list", "--reverse", "--parents", `${state.base}..${state.tip}`]).split("\n").filter(Boolean);
    const clean = state.rows.filter(row => row.status === "clean");
    const members = clean.map((row, index) => `${row.commit} ${clean[index - 1]?.commit ?? state.base}`);
    if ((!clean.length && state.base !== state.tip) || JSON.stringify(commits) !== JSON.stringify(members)) {
      throw new Error("Batch tip does not match its clean membership; rebuild required");
    }
    for (const row of clean) {
      if (!row.head.startsWith(row.reviewed) || row.head !== row.view.headRefOid || !row.patch
        || patchId(state.work, row.reviewBase, row.head) !== row.patch
        || patchId(state.work, `${row.commit}^`, row.commit) !== row.patch) {
        throw new Error(`Batch patch for #${row.number} does not match its reviewed head; rebuild required`);
      }
    }
  }

  private invalidate(state: RunState): void {
    if (state.gated) {
      const { candidate, tip, members, carried } = state.gated;
      state.validationHistory = [...state.validationHistory ?? [], { candidate, tip, members, carried }].slice(-MAX_MAIN_REFRESHES - 1);
    }
    state.gated = null;
  }

  private revalidate(state: RunState): void {
    this.invalidate(state);
    if (state.refreshes >= MAX_MAIN_REFRESHES) {
      state.revalidationExhausted = true;
      this.save(state);
    }
    state.refreshes = nextRefresh(state.refreshes);
    this.save(state);
  }

  private identity(cwd: string): void {
    verifyBatchIdentity(cwd);
  }

  private async assertMachineForgePrincipal(repository: string): Promise<void> {
    // GitHub's rebase merge replaces the committer on the server. Local Git
    // identity and hooks cannot protect that write. This endpoint authenticates
    // an App installation; PATs and App user tokens cannot use it. /user cannot
    // prove this because installation tokens cannot access that endpoint.
    try {
      const accessible = await this.gh([
        "api", "installation/repositories?per_page=100", "--hostname", "github.com", "--paginate",
        "--jq", `.repositories[] | select(.full_name == "${repository}") | .full_name`,
      ]);
      if (accessible.trim() === repository) return;
    } catch { /* An unreadable principal must refuse the server-side write. */ }
    const remedy = isDeclaredRepository(repository, process.env)
      ? "The GitHub App installation could not prove access to this repository. Ask the installation owner to check its encrypted App credential and repository installation, then launch a new merger."
      : "This merger has no GitHub App routing for this repository. Ask the installation owner to add the repository to forge-app-repositories.json in the running Delegatus state directory (a JSON array of owner/name strings), then launch a new merger.";
    throw new Error(`Forge rebase merge requires a verified machine principal; personal or unverified credentials refused. ${remedy} See CONTRIBUTING.md, GitHub writes from launched agents and from the engine.`);
  }

  private async assertGhCapabilities(): Promise<void> {
    // headRefOid first joined the CLI's JSON field list in gh 2.18.0.
    let version = "";
    try { version = await this.gh(["--version"]); } catch { /* Refuse an unknown metadata capability. */ }
    const match = /^gh version (\d+)\.(\d+)\.\d+\b/.exec(version);
    if (!match || !(Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 18))) {
      throw new Error("Missing gh capability: pr view --json headRefOid (requires gh >= 2.18.0)");
    }
  }

  private async view(number: number): Promise<PrView> {
    const view = JSON.parse(await this.gh(["pr", "view", String(number), "--json", PR_FIELDS])) as PrView;
    if (view.number !== number || !/^[a-f0-9]{40}$/.test(view.headRefOid)) throw new Error("Invalid PR response");
    view.closingIssuesReferences = await this.closingReferences(number);
    return view;
  }

  private async closingReferences(number: number): Promise<PrView["closingIssuesReferences"]> {
    // gh 2.45 does not expose this field through `pr view --json`. GraphQL
    // pagination preserves all references, including members closing >100 issues.
    const references = await this.gh(["api", "graphql", "--paginate",
      "-F", "owner={owner}", "-F", "name={repo}", "-F", `number=${number}`,
      "-f", "query=query($owner:String!,$name:String!,$number:Int!,$endCursor:String) { repository(owner:$owner,name:$name) { pullRequest(number:$number) { closingIssuesReferences(first:100,after:$endCursor) { nodes { number repository { nameWithOwner } } pageInfo { hasNextPage endCursor } } } } }",
      "--jq", '.data.repository.pullRequest.closingIssuesReferences.nodes[] | .repository.nameWithOwner + "#" + (.number | tostring)']);
    return references.trim() ? references.trim().split(/\s+/).map(value => {
      const match = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(value);
      const issue = Number(match?.[2]);
      if (!match || !Number.isSafeInteger(issue)) throw new Error("Invalid closing issue response");
      return { repository: match[1]!, number: issue };
    }) : [];
  }

  private async unchanged(row: BatchRow): Promise<boolean> {
    const view = await this.view(row.number);
    // An edited PR body changes what the member closes without moving its head.
    row.view.closingIssuesReferences = view.closingIssuesReferences;
    return view.state === "OPEN" && !view.isDraft && view.baseRefName === "main"
      && view.headRefOid === row.head && view.headRefName === row.view.headRefName;
  }

  private async repository() {
    const name = (await this.gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])).trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error("Invalid repository response");
    return name;
  }

  private lanes(repository: string): LaneSnapshot {
    const snapshot = JSON.parse(readFileSync(join(dirname(this.stateFile), "merge-batch-lanes.json"), "utf8")) as LaneSnapshot;
    if (snapshot.repository !== repository || !snapshot.pulls) throw new Error("Wrong lane snapshot repository");
    return snapshot;
  }

  private async requiredChecks(repository: string): Promise<RequiredCheck[]> {
    const protection = JSON.parse(await this.gh(["api", `repos/${repository}/branches/main/protection`])) as {
      required_status_checks?: { strict?: boolean; contexts?: string[]; checks?: { context: string; app_id?: number | null }[] };
    };
    const appBound = protection.required_status_checks?.checks ?? [];
    const appBoundNames = new Set(appBound.map(check => check.context));
    const required: RequiredCheck[] = [...new Map([
      ...(protection.required_status_checks?.contexts ?? []).filter(context => !appBoundNames.has(context))
        .map(context => [context, { context }] as const),
      ...appBound.map(check => [JSON.stringify([check.context, check.app_id ?? null]), check] as const),
    ]).values()];
    if (!required.length || protection.required_status_checks?.strict !== true) throw new Error("Cannot establish strict required checks from branch protection");
    return required;
  }

  private async eligibility(snapshot: LaneSnapshot, view: PrView, required: RequiredCheck[]): Promise<Picked | string> {
    const { number, headRefOid: head, headRefName: branch } = view;
    const hold = batchHold(snapshot, number);
    if (hold) return hold;
    const lane = snapshot.pulls[number]!.owner;
    if (lane !== null && (!lane.id || lane.id !== lane.ownerId || lane.repository !== snapshot.repository
      || lane.number !== number || lane.branch !== "refs/heads/" + branch)) throw new Error("Unverified delivery owner for #" + number);
    const votes = await this.votes(snapshot.repository, number, view.reviewDecision, head);
    if (votes.blocked) return "human change request";
    const passed = lane && laneCoversHead(lane, head);
    if (!passed && !votes.approved) return "no current-head lane pass or approval";
    const runs = await this.checkRuns(snapshot.repository, head);
    const current = JSON.parse(await this.gh(["pr", "view", String(number), "--json",
      "number,state,isDraft,baseRefName,headRefName,headRefOid,reviewDecision,statusCheckRollup"])) as PrView & { statusCheckRollup?: Check[] };
    if (current.number !== number || current.state !== "OPEN" || current.baseRefName !== "main" || current.headRefName !== branch
      || current.headRefOid !== head || current.isDraft !== view.isDraft
      || (current.reviewDecision || null) !== (view.reviewDecision || null)) throw new Error("PR changed, reselect #" + number);
    const verdict = requiredVerdict(required, [...(current.statusCheckRollup ?? []), ...runs]);
    if (verdict !== "green") return "required checks " + verdict;
    return { number, head, branch, source: passed ? "lane" : "approval", lane: lane?.id };
  }

  async select(scope?: string, save = true): Promise<Selection> {
    if (existsSync(this.stateFile)) throw new Error("Selection requires a fresh run directory");
    const limit = scope === undefined ? undefined : parseReviewedPrs(scope);
    const repository = await this.repository();
    const snapshot = this.lanes(repository);
    const required = await this.requiredChecks(repository);
    const raw = await this.gh(["api", "graphql", "--paginate", "-F", "owner={owner}", "-F", "name={repo}",
      "-f", "query=query OpenPulls($owner:String!,$name:String!,$endCursor:String) { repository(owner:$owner,name:$name) { "
        + "pullRequests(first:100,after:$endCursor,states:OPEN,baseRefName:\"main\") { nodes { number state isDraft baseRefName headRefName headRefOid reviewDecision } pageInfo { hasNextPage endCursor } } } }",
      "--jq", ".data.repository.pullRequests.nodes[] | @json"]);
    const views = raw.split("\n").filter(Boolean).map(line => JSON.parse(line) as PrView).sort((a, b) => a.number - b.number);
    const held = liveBatchHolds(repository, views.map(view => view.number));
    const seen = new Set<number>();
    const excluded: Selection["excluded"] = [];
    const candidates: Picked[] = [];
    const drafts: { view: PrView; candidate: Picked }[] = [];
    for (const view of views) {
      const { number } = view;
      if (!Number.isSafeInteger(number) || number < 1 || seen.has(number) || !/^[a-f0-9]{40}$/.test(view.headRefOid)
        || typeof view.isDraft !== "boolean" || !view.headRefName || view.state !== "OPEN" || view.baseRefName !== "main") {
        throw new Error("Invalid or changing open PR list");
      }
      seen.add(number);
      const pin = limit?.find(pair => pair.number === number);
      const result = limit && !pin ? "outside scope" : pin && !view.headRefOid.startsWith(pin.reviewed) ? "head moved"
        : isMergeBatchHead(view.headRefName) ? "batch branch"
        : held.has(number) ? "merge held"
        : await this.eligibility(snapshot, view, required);
      if (typeof result === "string") excluded.push({ number, reason: result });
      else {
        candidates.push(result);
        if (view.isDraft) drafts.push({ view, candidate: result });
      }
    }
    for (const pin of limit ?? []) if (!seen.has(pin.number)) excluded.push({ number: pin.number, reason: "not open against main" });
    git(this.repo, ["fetch", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main",
      ...candidates.map(pr => "refs/pull/" + pr.number + "/head")]);
    const main = git(this.repo, ["rev-parse", "origin/main"]);
    const fetched = readFileSync(git(this.repo, ["rev-parse", "--path-format=absolute", "--git-path", "FETCH_HEAD"]), "utf8").split("\n");
    if (!fetched.some(line => line.startsWith(main + "\t"))) throw new Error("Main moved during fetch");
    const result: Selection = { repository, main, scope, candidates, pairs: 0, conflicts: [], chosen: [], excluded, integration: [] };
    const clean: { number: number; merged: string }[] = [];
    for (const pr of candidates) {
      if (!fetched.some(line => line.startsWith(pr.head + "\t") && line.includes("pull/" + pr.number + "/head"))) {
        throw new Error("Fetched head moved, reselect #" + pr.number);
      }
      const merged = mainResult(this.repo, main, pr.head);
      if (merged === null) {
        result.integration.push({ number: pr.number, head: pr.head, lane: pr.lane, action: "integration", reason: "main conflict" });
        excluded.push({ number: pr.number, reason: "main conflict" });
        continue;
      }
      let neighbour: number | undefined;
      for (const earlier of clean) {
        result.pairs++;
        if (!conflicts(this.repo, earlier.merged, merged, main)) continue;
        result.conflicts.push([earlier.number, pr.number]);
        if (result.chosen.some(pair => pair.number === earlier.number)) neighbour ??= earlier.number;
      }
      clean.push({ number: pr.number, merged });
      if (neighbour) excluded.push({ number: pr.number, reason: "conflicts with #" + neighbour });
      else result.chosen.push({ number: pr.number, reviewed: pr.head });
    }
    if (!save && drafts.length) throw new Error("Draft status changed, reselect");
    if (save) {
      // Only the explicit select command may change draft status. Build's
      // receipt replay must never ready a newly added or re-drafted PR.
      for (const { view, candidate } of drafts) {
        const verify = async (isDraft: boolean) => {
          const policy = await this.requiredChecks(repository);
          const fresh = this.lanes(repository);
          const current = await this.eligibility(fresh, { ...view, isDraft }, policy);
          if (typeof current === "string" || current.lane !== candidate.lane || current.source !== candidate.source
            || JSON.stringify(fresh.pulls[view.number]) !== JSON.stringify(this.lanes(repository).pulls[view.number])) {
            throw new Error("Draft eligibility changed, reselect #" + candidate.number);
          }
        };
        await verify(true);
        if (liveBatchHolds(repository, [candidate.number]).size || batchHold(this.lanes(repository), candidate.number)) {
          throw new Error("Draft eligibility changed, reselect #" + candidate.number);
        }
        await this.gh(["pr", "ready", String(candidate.number), "--repo", repository]);
        await verify(false);
      }
      const latest = this.lanes(repository);
      for (const pr of candidates) {
        if (batchHold(latest, pr.number)) throw new Error("Eligibility changed, reselect #" + pr.number);
      }
      writeFileSync(this.stateFile + ".selection", JSON.stringify(result), { mode: 0o600 });
    }
    return result;
  }

  // The merger asks the seat to perform the writes and reads back the
  // resulting work IDs. This driver has no board or lane write authority.
  verifyHandoffs(routes: Handoff[]) {
    if (!routes.length) return [];
    const path = join(dirname(this.stateFile), "merge-batch-handoffs.json");
    const receipts: { number: number; head: string; action: string; laneId?: string; taskId?: string }[] =
      existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
    return routes.map(route => {
      const match = receipts.find(receipt => receipt.number === route.number && receipt.head === route.head
        && receipt.action === route.action && (route.action === "integration" ? receipt.laneId?.trim()
          : route.lane ? receipt.laneId === route.lane : receipt.taskId?.trim()));
      if (!match) throw new Error("Missing " + route.action + " handoff for #" + route.number + " at " + route.head);
      return match;
    });
  }

  private routeExclusions(state: RunState) {
    if (!state.selected) return;
    const routes = state.handoffs ??= [];
    for (const row of state.rows) {
      if (!["deferred", "culprit"].includes(row.status) || routes.some(route => route.number === row.number)) continue;
      const lane = state.selected.candidates.find(pr => pr.number === row.number)?.lane;
      const action = row.status === "deferred" ? "integration" : "fix";
      if (action === "integration" && conflicts(state.work, state.base, row.head)) row.detail = "main conflict";
      const diagnostics = [...new Set(state.attributionLog.filter(entry => entry.prs.includes(row.number) && entry.diagnostic)
        .map(entry => entry.diagnostic!))];
      const diagnostic = diagnostics.length ? diagnostics.join("\n") : undefined;
      routes.push({ number: row.number, head: row.head, lane, action, reason: row.detail, diagnostic });
    }
  }

  private assertReleased(state: RunState, repository: string) {
    // Automatic batches always use selection. A manual run can also carry
    // trusted evidence and must respect it when present.
    const members = state.rows.filter(row => row.status === "clean");
    const held = liveBatchHolds(repository, members.map(row => row.number));
    const snapshot = state.selected || existsSync(join(dirname(this.stateFile), "merge-batch-lanes.json"))
      ? this.lanes(repository) : null;
    for (const row of members) {
      if (held.has(row.number) || (snapshot && batchHold(snapshot, row.number))) throw new Error("Eligibility changed, reselect #" + row.number);
    }
  }

  private async checkSelected(state: RunState, repository: string) {
    if (!state.selected) return;
    if (repository !== state.selected.repository) throw new Error("Selection repository changed");
    const snapshot = this.lanes(repository);
    const required = await this.requiredChecks(repository);
    for (const row of state.rows.filter(row => row.status === "clean")) {
      const view = await this.view(row.number);
      const current = await this.eligibility(snapshot, view, required);
      const original = state.selected.candidates.find(pr => pr.number === row.number);
      if (typeof current === "string" || !original || view.state !== "OPEN" || view.isDraft !== false || view.baseRefName !== "main"
        || current.head !== row.head || current.branch !== original.branch || current.lane !== original.lane) {
        throw new Error("Eligibility changed, reselect #" + row.number);
      }
    }
  }

  /** The stage guard admits a batch push only with this receipt. A carried
   * tip gets one only when the tip it replaces had one. */
  private recordStageGate(state: RunState, carriedFrom?: string) {
    const directory = process.env.LLV_STAGE_GIT_RECEIPT;
    if (!directory || (carriedFrom && !stageBatchGateRecorded(directory, carriedFrom))) return;
    recordStageBatchGate(directory, { branch: state.branch, main: state.base, tip: state.tip, members: candidateOf(state).prs });
  }

  private requireGate(state: RunState) {
    if (!state.selected) {
      if (process.env.LLV_STAGE_GIT_RECEIPT && membershipOf(state).length && !validationMatches(state)) {
        throw new Error("A pipeline stage publishes only a gated batch. Run gate --local, then land");
      }
      return;
    }
    this.verifyHandoffs(state.handoffs ?? []);
    if (membershipOf(state).length && !validationMatches(state)) throw new Error("Selected membership needs gate --local through delegatus-heavy");
  }

  async build(input: string): Promise<RunState> {
    if (existsSync(this.stateFile)) throw new Error("A batch already exists in this TMPDIR; use a fresh run directory");
    if (input !== "--selected" && existsSync(this.stateFile + ".selection")) throw new Error("Use build --selected for this run");
    const selected: Selection | undefined = input === "--selected" ? JSON.parse(readFileSync(this.stateFile + ".selection", "utf8")) : undefined;
    if (selected && JSON.stringify(await this.select(selected.scope, false)) !== JSON.stringify(selected)) throw new Error("Selection changed, reselect");
    const pairs = selected ? selected.chosen : parseReviewedPrs(input);
    if (!pairs.length) throw new Error("Empty selection, route integration without building");
    await this.assertGhCapabilities();
    this.identity(this.repo);
    git(this.repo, ["fetch", "origin", "main"]);
    const base = git(this.repo, ["rev-parse", "origin/main"]);
    if (selected && selected.main !== base) throw new Error("Main changed, reselect");
    const root = mkdtempSync(join(dirname(this.stateFile), "merge-batch-"));
    const branch = `${BATCH_BRANCH_PREFIX}${randomUUID()}`;
    const work = join(root, "checkout");
    git(this.repo, ["worktree", "add", "-b", branch, work, base]);
    // The worktree sweep removes only checkouts with a record of who made them.
    recordWorktreeProvenance(work, { creator: "merge-batch", id: branch });
    const state: RunState = { version: 3, repo: realpathSync(this.repo), work, branch, base, tip: base,
      selected, handoffs: selected?.integration, rows: [], gated: null, batch: null, published: null, refreshes: 0, landed: false, building: true, gates: [], attributionLog: [] };
    // Save ownership before any batch mutation, so failures remain inspectable.
    this.save(state);
    for (const pair of pairs) {
      const view = await this.view(pair.number);
      git(work, ["fetch", "origin", `refs/pull/${pair.number}/head`]);
      // Even an ineligible PR supplies immutable patch scope for discovery.
      // Resolve abbreviations once; the reviewed head never follows the forge.
      const head = git(work, ["rev-parse", `${pair.reviewed}^{commit}`]);
      const reviewBase = git(work, ["merge-base", base, head]);
      const row: BatchRow = { ...pair, head, reviewBase, view, patch: "", status: "head-moved", commit: "", paths: [], detail: "" };
      state.rows.push(row);
      if (view.state !== "OPEN" || view.isDraft || view.baseRefName !== "main" || !view.headRefOid.startsWith(pair.reviewed)) continue;
      if (git(work, ["rev-parse", "FETCH_HEAD"]) !== view.headRefOid) continue;
      row.patch = patchId(work, reviewBase, row.head);
      row.status = "clean";
    }
    if (selected && state.rows.some(row => row.status !== "clean")) throw new Error("Reviewed head changed, reselect");
    if (selected) await this.checkSelected(state, selected.repository);
    else if (existsSync(join(dirname(this.stateFile), "merge-batch-lanes.json"))) this.assertReleased(state, await this.repository());
    await this.rebuild(state);
    return state;
  }

  private async rebuild(state: RunState, previousMembers?: Membership): Promise<void> {
    this.assertTip(state);
    this.invalidate(state);
    state.gates = [];
    state.building = true;
    this.save(state);
    git(state.work, ["reset", "--hard", state.base]); // Only this run's owned worktree.
    for (const row of state.rows) {
      if (row.status !== "clean") continue;
      row.commit = "";
      row.paths = [];
      if (!await this.unchanged(row)) { row.status = "head-moved"; continue; }
      const previous = git(state.work, ["rev-parse", "HEAD"]);
      try { git(state.work, ["merge", "--squash", "--", row.head]); }
      catch (error) {
        const conflicts = git(state.work, ["diff", "--name-only", "--diff-filter=U"]);
        git(state.work, ["reset", "--hard", previous]);
        if (!conflicts) throw error;
        row.status = "deferred"; row.detail = "conflict";
        continue;
      }
      const applied = git(state.work, ["patch-id", "--stable"], git(state.work, ["diff", "--cached", "--binary", "-U0"]) + "\n").split(" ")[0];
      if (!row.patch || applied !== row.patch) {
        git(state.work, ["reset", "--hard", previous]);
        row.status = "deferred"; row.detail = "changed patch";
        continue;
      }
      const authors = git(state.work, ["rev-list", `${git(state.work, ["merge-base", state.base, row.head])}..${row.head}`])
        .split("\n").filter(Boolean).map((sha) => {
          const [name, email, message] = git(state.work, ["show", "-s", "--format=%an%x00%ae%x00%B", sha]).split("\0");
          return { name: name!, email: email!, message: message! };
        });
      let message: string;
      try { message = batchMessage(row.number, row.view.title, row.view.body, authors); }
      catch {
        git(state.work, ["reset", "--hard", previous]);
        row.status = "culprit";
        row.culpritSource = "commit attribution";
        row.detail = "privacy: batch attribution refused";
        continue;
      }
      this.identity(state.work);
      git(state.work, ["commit", "-F", "-"], message);
      row.commit = git(state.work, ["rev-parse", "HEAD"]);
      row.paths = git(state.work, ["diff", "--name-only", "-z", previous, row.commit]).split("\0").filter(Boolean);
      row.status = "clean"; row.detail = "";
    }
    state.tip = git(state.work, ["rev-parse", "HEAD"]);
    if (state.selected) this.assertReleased(state, state.selected.repository);
    this.routeExclusions(state);
    delete state.building;
    if (previousMembers && !sameMembership(previousMembers, membershipOf(state))) this.revalidate(state);
    this.save(state);
  }

  private async gateCommand(cwd: string, gate: Gate, testCorpus: false | Record<string, string> = false): Promise<CommandResult> {
    if (gate.id === "privacy") {
      const state = this.read();
      const baseIndex = gate.args.indexOf("--base");
      const base = baseIndex >= 0 ? gate.args[baseIndex + 1]! : state.base;
      return this.trustedPrivacy(state, ["--check-commits", "--require-known-values"], cwd, base);
    }
    let args = gate.args;
    // Stored runs may still have the former bunx command. Upgrade it without
    // dropping its first path. Use the driver's helper during bisect too:
    // the baseline commit may predate eslint-changes.ts entirely.
    if (gate.id === "eslint") {
      const modern = args[1] === "scripts/eslint-changes.ts";
      args = ["bun", join(import.meta.dir, "eslint-changes.ts"), "--base", modern ? args[3]! : this.read().base, ...args.slice(modern ? 4 : 3)];
    }
    const corpus = gate.id === "tests" && testCorpus ? testCorpus : undefined;
    if (gate.id === "tests" || gate.id === "eslint") {
      const prefix = gate.id === "tests" ? 2 : 4;
      let files = args.slice(prefix).filter((path) => existsSync(join(cwd, path)) && statSync(join(cwd, path)).isFile());
      if (corpus) files = args.slice(prefix).filter(path => Object.hasOwn(corpus, path.replace(/^\.\//, "")));
      if (!files.length) return gate.id === "tests" && args.length > prefix
        ? { code: 1, output: "Stable regression test corpus is unavailable at this bisect subject" }
        : { code: 0, output: "" };
      args = [...args.slice(0, prefix), ...files];
    }
    const stateDir = mkdtempSync(join("/var/tmp", "merge-gate-state-"));
    const backups = new Map<string, Buffer | null>();
    const createdDirectories: string[] = [];
    try {
      if (corpus) for (const path of args.slice(2).map(path => path.replace(/^\.\//, ""))) {
        const contents = corpus[path]!;
        const absolute = prepareCorpusPath(cwd, path, createdDirectories);
        backups.set(path, existsSync(absolute) ? readFileSync(absolute) : null);
        writeFileSync(absolute, Buffer.from(contents, "base64"));
      }
      const reportFile = join(stateDir, "tests.xml");
      // Add runner options after the file/corpus selection above. Gate args
      // also serve as the resolution's file inventory and contain paths only.
      if (gate.id === "tests") args = [...args, "--timeout=60000"];
      if (gate.report) args = [...args, "--reporter=junit", "--reporter-outfile", reportFile];
      if (gate.filter) args = [...args, ...gate.filter];
      const env = gate.id === "tests" ? testEnvironment(stateDir) : isolatedEnvironment(stateDir, process.env);
      const result = await this.gateRun(cwd, gate.id, args, env);
      return gate.report ? { ...result, report: existsSync(reportFile) ? readFileSync(reportFile, "utf8") : result.report } : result;
    } finally {
      for (const [path, contents] of backups) {
        const absolute = join(cwd, path);
        if (contents === null) unlinkSync(absolute);
        else writeFileSync(absolute, contents);
      }
      for (const directory of createdDirectories.reverse()) rmdirSync(directory);
      rmSync(stateDir, { recursive: true, force: true });
    }
  }

  async bisectSubject(gate: Gate): Promise<CommandResult> {
    return this.gateCommand(this.read().work, gate);
  }

  private async culprit(state: RunState, gate: Gate): Promise<BatchRow> {
    git(state.work, ["checkout", "--detach", state.base]);
    try {
      if ((await this.gateCommand(state.work, gate)).code !== 0) throw new Error(`Baseline fails ${gate.id}; cannot attribute to a PR`);
    } finally { git(state.work, ["checkout", state.branch]); }
    const commandFile = join(dirname(this.stateFile), `merge-bisect-${randomUUID()}.json`);
    const interruptionFile = `${commandFile}.interrupted`;
    writeFileSync(commandFile, JSON.stringify({ stateFile: this.stateFile, repo: this.repo, gate }), { mode: 0o600 });
    try {
      git(state.work, ["bisect", "start", state.tip, state.base]);
      const result = await this.run(state.work, ["git", "bisect", "run", process.execPath, import.meta.path, "_bisect", commandFile]);
      if (existsSync(interruptionFile)) throw new GateUnavailable(readFileSync(interruptionFile, "utf8"));
      if (result.code !== 0) throw new Error(`Bisect could not attribute ${gate.id}: ${result.output.slice(-4_000)}`);
      const bad = git(state.work, ["rev-parse", "refs/bisect/bad"]);
      const row = state.rows.find((entry) => entry.status === "clean" && entry.commit === bad);
      if (!row) throw new Error(`Bisect found no batch PR for ${gate.id}`);
      return row;
    } finally {
      git(state.work, ["bisect", "reset", state.branch]);
      rmSync(commandFile);
      rmSync(interruptionFile, { force: true });
    }
  }

  /** Each file runs alone. A between-test error, a runner disagreement or a
   * missing report is recorded as that file's fault, never thrown: whether it
   * stops anything depends on what native main produced for the same file.
   * When a file cannot complete, the named `focus` cases run again by
   * themselves, together and then one by one if that aborts too, so a case
   * the file reached keeps its result whatever another named case does,
   * a namesake included (`only` skips the full run). Neither marks the file
   * completed. */
  private async testSample(cwd: string, files: string[], corpus: false | Record<string, string>,
    focus: { sites: TestSite[]; only?: boolean; names?: string[] } = { sites: [] }): Promise<BatchTestRun> {
    const started = performance.now();
    const sample: BatchTestRun = { failures: [], passed: [], completed: [], elapsedMs: 0 };
    for (const file of files) {
      if (!focus.only) {
        // Cross-file discovery matches the runtime case name in every suite.
        // Unrelated bodies stay skipped; JUnit still inventories registrations.
        const filter = focus.names ? ["--test-name-pattern=(?:^| )(?:"
          + focus.names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")$", "--pass-with-no-tests"] : undefined;
        const result = await this.gateCommand(cwd, { id: "tests", args: ["bun", "test", `./${file}`], report: true, filter }, corpus);
        let parsed: ReturnType<typeof parseReport> | undefined;
        const source = detectorSource(corpus, file);
        try { parsed = parseReport(result.report ?? "", result.output, file, cwd, false, source); }
        catch {
          // A complete JUnit report keeps its cases when only the console's
          // between-test diagnostics could not be read.
          try {
            parsed = parseReport(result.report ?? "", "", file, cwd, false, source);
            parsed.failures.push(fileFault(file, "<between-tests error> unidentified diagnostics"));
          } catch { sample.failures.push(fileFault(file, INCOMPLETE_FILE)); }
        }
        if (parsed) {
          addUnique(sample.registered ??= [], registeredTests(parsed));
          if (parsed.skipped?.length) (sample.skipped ??= []).push(...parsed.skipped);
          if ((result.code === 0) !== (parsed.failures.length === 0)) parsed.failures.push(fileFault(file, `<runner exit ${result.code} disagrees with report>`));
          sample.failures.push(...parsed.failures); sample.passed.push(...parsed.passed); sample.completed.push(file);
          continue;
        }
      }
      const sites = focus.sites.filter(site => site.file === file && site.kind === "test");
      if (!sites.length) continue;
      // One named case that aborts must not erase another's result: when the
      // named cases cannot report together, each runs by itself.
      if (sites.length > 1 && await this.focusedSample(cwd, file, sites, corpus, sample)) continue;
      for (const site of sites) await this.focusedSample(cwd, file, [site], corpus, sample, true);
    }
    sample.elapsedMs = performance.now() - started;
    return sample;
  }

  /** Records the named cases' results only from a consistent report of them;
   * returns whether there was one. `alone` runs one case without its
   * namesakes: Bun filters by name only, so every occurrence of the name runs,
   * and a preload fails each one before its body except the case's own. */
  private async focusedSample(cwd: string, file: string, sites: TestSite[], corpus: false | Record<string, string>, sample: BatchTestRun,
    alone = false): Promise<boolean> {
    const run = async (executedIndex?: number) => {
      const guard = executedIndex === undefined ? undefined : join(dirname(this.stateFile), `merge-occurrence-${randomUUID()}.ts`);
      if (guard) writeFileSync(guard, `const { beforeEach } = require("bun:test");\nlet executed = 0;\n`
        + `beforeEach(() => { if (executed++ !== ${executedIndex}) throw new Error("merge-batch: a namesake of the case under test"); });\n`, { mode: 0o600 });
      try {
        const filter = [...testNameFilter(sites), ...guard ? [`--preload=${guard}`] : []];
        const result = await this.gateCommand(cwd, { id: "tests", args: ["bun", "test", `./${file}`], report: true, filter }, corpus);
        const parsed = parseReport(result.report ?? "", result.output, file, cwd, true, detectorSource(corpus, file));
        // Bun exits 1 when a filter matches nothing. Its complete JUnit still
        // lists registered cases, including skipped ones; retain their identities.
        const noMatch = result.code === 1 && !parsed.failures.length && !parsed.passed.length
          && /^error: regex "[^\n]*" matched 0 tests\. Searched 1 file \(skipping \d+ tests?\)/m.test(result.output);
        if ((!noMatch && (result.code === 0) !== (parsed.failures.length === 0)) || parsed.failures.some(site => site.kind !== "test")) return undefined;
        const registered = registeredTests(parsed);
        return { ...parsed, registered };
      } finally { if (guard) rmSync(guard, { force: true }); }
    };
    try {
      if (alone) {
        const site = sites[0]!;
        const identity = observedIdentity(site);
        const matches = (other: TestSite) => identity !== undefined && observedIdentity(other) === identity;
        const atOccurrence = (other: TestSite) => testIdentity(other) === testIdentity(site);
        const executedCases = (parsed: { failures: TestSite[]; passed: TestSite[] }) => {
          const executed = [...parsed.failures, ...parsed.passed].sort((a, b) => (a.occurrence ?? 0) - (b.occurrence ?? 0));
          return executed.some(other => namesakeIdentity(other) !== namesakeIdentity(site)) ? undefined : executed;
        };
        // JUnit numbers a skipped namesake while the preload counts only
        // executed cases. A probe that lets no body run tells them apart.
        const probe = await run(-1);
        if (probe) addUnique(sample.registered ??= [], probe.registered);
        if (probe && !probe.registered.some(other => matches(other) || atOccurrence(other))) {
          (sample.absent ??= []).push(site);
          return true;
        }
        const probed = probe && !probe.passed.length ? executedCases(probe) : undefined;
        const index = probed?.findIndex(matches) ?? -1;
        if (index < 0) return false;
        const parsed = await run(index);
        const executed = parsed && executedCases(parsed)?.[index];
        if (!executed || !matches(executed)) return false;
        (parsed!.failures.includes(executed) ? sample.failures : sample.passed).push(executed);
        return true;
      }
      const parsed = await run();
      if (!parsed) return false;
      addUnique(sample.registered ??= [], parsed.registered);
      const named = new Set(sites.flatMap(site => {
        const identity = observedIdentity(site);
        return identity === undefined ? [] : [identity];
      }));
      const executed = new Set<string>();
      for (const outcome of ["failures", "passed"] as const) {
        for (const site of parsed[outcome]) {
          const identity = observedIdentity(site);
          if (identity === undefined || !named.has(identity)) continue;
          sample[outcome].push(site);
          executed.add(identity);
        }
      }
      // Missing cases need their own inventory probe: a skipped or aborting
      // namesake cannot certify absence for another requested case.
      return sites.every(site => executed.has(observedIdentity(site) ?? ""));
    } catch (error) {
      if (error instanceof GateUnavailable) throw error;
      return false; // The named cases cannot complete and stay unreported.
    }
  }

  private async testSubject(state: RunState, files: string[], removed?: number[], stable: false | Record<string, string> = false,
    focus: { sites: TestSite[]; only?: boolean; names?: string[] } = { sites: [] }): Promise<BatchTestRun> {
    return this.subject(state, removed, async work => {
      const selected = stable ? files : files.filter(file => existsSync(join(work, file)) && statSync(join(work, file)).isFile());
      const sample = await this.testSample(work, selected, stable, focus);
      addUnique(sample.absent ??= [], focus.sites.filter(site => !selected.includes(site.file)));
      return sample;
    });
  }

  private async subject<T>(state: RunState, removed: number[] | undefined, check: (work: string) => Promise<T>): Promise<T> {
    const work = join(dirname(this.stateFile), `test-subject-${randomUUID()}`);
    git(state.work, ["worktree", "add", "--detach", work, state.base]);
    recordWorktreeProvenance(work, { creator: "merge-batch", id: state.branch });
    try {
      if (removed) for (const row of state.rows) {
        if (row.status !== "clean" || removed.includes(row.number)) continue;
        try { git(work, ["cherry-pick", row.commit], undefined, { ...process.env, LLV_SKIP_HOOKS: "1" }); }
        catch { throw new Error("Behaviour conflict while removing a PR; batch not gated"); }
      }
      const install = await this.gateCommand(work, { id: "dependencies", args: ["bun", "install", "--frozen-lockfile"] }, false);
      if (install.code) throw new Error(`${removed ? "PR removal" : "Baseline"} dependency gate cannot run; batch not gated`);
      return await check(work);
    } finally { git(state.work, ["worktree", "remove", "--force", work]); }
  }

  private treeTests(state: RunState, files: readonly TreeTestFile[]): Record<string, string> {
    const corpus: Record<string, string> = {};
    for (const { file, mode, blob } of files) {
      if (!/^100(?:644|755)$/.test(mode) || !blob) throw new Error("Test file must be a regular tracked file");
      corpus[file] = execFileSync("git", ["--no-replace-objects", "cat-file", "blob", blob], { cwd: state.work, maxBuffer: 16 * 1024 * 1024 }).toString("base64");
    }
    return corpus;
  }

  private detectors(state: RunState, validation: Validation, selection: NonNullable<GatePlan["detectors"]>): Detector[] {
    // The plan reads immutable reviewed changes and candidate paths. A
    // reviewed blob has authority only when this member changed its file.
    const prs = validation.candidate.prs.map(pr => pr.number);
    // Browser files participate in corpus identity and ownership even when
    // this batch skips the campaign. Restore the planner's path order.
    const corpus = (files: readonly TreeTestFile[], excluded: readonly TreeTestFile[]) => this.treeTests(state,
      excluded.length ? [...files, ...excluded].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0) : files);
    const all: Detector[] = [{ source: "native candidate", corpus: corpus(selection.native, selection.excluded.native) },
      ...selection.reviewed.map((row, index) => ({
        source: `#${row.number}@${state.rows.find(member => member.number === row.number)!.head}`, pr: row.number,
        corpus: corpus(row.head, selection.excluded.reviewed[index]!.head),
      }))];
    const bases = new Map(selection.reviewed.map((row, index) => [row.number, corpus(row.base, selection.excluded.reviewed[index]!.base)]));
    const main = corpus(selection.main, selection.excluded.main);
    const member = (detector: Detector) => detector.pr === undefined || prs.includes(detector.pr);
    // A changed detector keeps its own assertions, even when another member
    // edited the same file. Clean main-contract updates preserve its patch.
    const applicable = all.filter(member).map(detector => {
      const row = state.rows.find(entry => entry.number === detector.pr);
      if (!row) return detector;
      const corpus = { ...detector.corpus };
      for (const [file, contents] of Object.entries(corpus)) {
        const base = bases.get(row.number)![file];
        if (base !== undefined && contents !== base) {
          const adapted = this.mainContractDetector(state, base, contents, main[file]);
          if (adapted !== undefined) {
            corpus[file] = adapted;
            (validation.adapted ??= []).push({ source: detector.source, file,
              reason: "main contract update merged with the unchanged reviewed test patch" });
          }
        }
      }
      return { ...detector, corpus };
    });
    // Contents derive only from immutable Git objects. Deduplication is local to
    // this validation; a rebuilt candidate starts with an empty set again.
    const seen = new Set<string>();
    const unseen = (detector: Detector) => Object.fromEntries(Object.entries(detector.corpus).filter(([file, contents]) => {
      const key = JSON.stringify([file, contents]);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }));
    const active = applicable.map(detector => ({ ...detector, corpus: unseen(detector) }));
    // A PR outside this candidate judges nothing in it: its test can import
    // code the candidate does not carry. Its native files still run above.
    for (const detector of all.filter(detector => !member(detector))) {
      for (const file of Object.keys(unseen(detector))) validation.notApplicable.push({ source: detector.source, file,
        reason: `#${detector.pr} is not in this candidate; its reviewed detector is skipped` });
    }
    if (!selection.browser) for (const detector of active) {
      for (const file of Object.keys(detector.corpus).filter(isBrowserTest)) {
        delete detector.corpus[file];
        validation.notApplicable.push({ source: detector.source, file, reason: "full browser campaign: opt in with gate --local --browser" });
      }
    }
    return active.filter(detector => Object.keys(detector.corpus).length);
  }

  /** Carry main's newer contract into an independently changed test without
   * changing the PR's reviewed patch. Conflicts, deletions and overlapping
   * patch changes retain the original detector and its existing stop rules. */
  private mainContractDetector(state: RunState, base: string, reviewed: string, main: string | undefined): string | undefined {
    if (main === undefined || main === base) return undefined;
    const root = mkdtempSync(join(dirname(this.stateFile), "contract-detector-"));
    const current = join(root, "current"), next = join(root, "next"), ancestor = join(root, "base");
    const patch = (before: string, after: string) => {
      writeFileSync(current, Buffer.from(before, "base64"));
      writeFileSync(next, Buffer.from(after, "base64"));
      let diff: string;
      try { diff = git(state.work, ["diff", "--no-index", "--binary", "-U0", "--", current, next]); }
      catch (error) {
        const failure = error as { status?: number; stdout?: Buffer };
        if (failure.status !== 1 || !failure.stdout) throw error;
        diff = failure.stdout.toString();
      }
      return git(state.work, ["patch-id", "--stable"], diff + "\n").split(" ")[0];
    };
    try {
      writeFileSync(current, Buffer.from(main, "base64"));
      writeFileSync(ancestor, Buffer.from(base, "base64"));
      writeFileSync(next, Buffer.from(reviewed, "base64"));
      let merged: string;
      try { merged = execFileSync("git", ["merge-file", "-p", current, ancestor, next],
        { cwd: state.work, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }).toString("base64"); }
      catch { return undefined; }
      return patch(base, reviewed) === patch(main, merged) ? merged : undefined;
    } finally { rmSync(root, { recursive: true, force: true }); }
  }

  private async movedTests(state: RunState, baseline: BatchTestRun, sites: TestSite[]) {
    const tests = sites.filter(site => site.kind === "test"
      && !baseline.registered?.some(other => namesakeIdentity(other) === namesakeIdentity(site)));
    if (!tests.length) return;
    // Reviewed deletions and rename sources retain templates whose expanded
    // runtime names never appear literally in source. Sample those native-main
    // files as well as literal-name matches outside the touched-test scope.
    const changed = state.rows.flatMap(row => git(state.work,
      ["diff", "--name-only", "--no-renames", "-z", row.reviewBase, row.head, "--"]).split("\0").filter(Boolean));
    const originalTests = selectTreeTests(changed, reviewedTestReader(state.work, changed)(state.base));
    const originals = Object.keys(this.treeTests(state, originalTests));
    let matches = "";
    try {
      matches = git(state.work, ["grep", "-l", "-z", "-F", ...tests.flatMap(site => ["-e", site.name]), state.base, "--",
        "*.test.ts", "*.test.tsx", "*.test.js", "*.test.jsx", "*.test.mjs", "*.test.cjs", "*.test.mts", "*.test.cts"]);
    } catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
    const files = [...new Set([...originals, ...matches.split("\0").filter(Boolean).map(path => path.slice(state.base.length + 1))])]
      .filter(file => (state.browser || !isBrowserTest(file)) && !baseline.completed.includes(file));
    if (files.length) {
      const native = await this.testSubject(state, files);
      addUnique(baseline.failures, native.failures); addUnique(baseline.passed, native.passed);
      addUnique(baseline.registered ??= [], native.registered ?? []);
      baseline.completed.push(...native.completed);
    }
    // A literal miss says nothing about expanded test.each titles or computed
    // names. Search the remaining native-main files through Bun before calling
    // a case new, using a name filter so unrelated test bodies do not run.
    const missing = tests.filter(test => !baseline.failures.some(other => other.kind === "test"
      && other.file !== test.file && other.name === test.name));
    if (!missing.length) return;
    const paths = git(state.work, ["ls-tree", "-r", "--name-only", "-z", state.base]).split("\0").filter(Boolean);
    const tracked = new Set(paths);
    const remaining = batchTests(paths, path => tracked.has(path))
      .filter(file => (state.browser || !isBrowserTest(file)) && !baseline.completed.includes(file));
    if (remaining.length) {
      const names = [...new Set(missing.map(test => test.name))];
      const filtered = await this.testSubject(state, remaining, undefined, false, { sites: [], names });
      // A filter can skip setup tests and create a failure on healthy main.
      // Use it only to locate files; exemptions need native full-file evidence.
      const candidates = [...new Set(filtered.failures
        .filter(test => test.kind === "test" && names.includes(test.name)).map(test => test.file))];
      if (candidates.length) {
        const native = await this.testSubject(state, candidates);
        addUnique(baseline.failures, native.failures); addUnique(baseline.passed, native.passed);
        addUnique(baseline.registered ??= [], native.registered ?? []);
        baseline.completed.push(...native.completed);
      }
    }
  }

  /** Removal keeps the detector deliberately. When that cannot distinguish a
   * member, native inventories prove which reviewed patch added the case. */
  private async memberTests(state: RunState, baseline: BatchTestRun, sites: TestSite[]) {
    const tests = sites.filter(site => site.kind === "test");
    const result = { preExisting: [] as TestSite[], added: [] as { test: TestSite; prs: number[] }[] };
    if (!tests.length) return result;
    // Only failures held by the all-removed control reach here. A namesake in
    // another main file must never suppress a regression that removal clears.
    await this.movedTests(state, baseline, tests);
    addUnique(result.preExisting, compareBatchTests(baseline, { failures: tests, passed: [], completed: [], elapsedMs: 0 }).preExisting);
    const pending = tests.filter(site => !result.preExisting.includes(site));
    if (!pending.length) return result;
    const native = await this.testSubject(state, [...new Set(pending.map(site => site.file))], undefined, false, { sites: pending, only: true });
    addUnique(baseline.failures, native.failures); addUnique(baseline.passed, native.passed);
    addUnique(baseline.absent ??= [], native.absent ?? []);
    addUnique(baseline.registered ??= [], native.registered ?? []);
    addUnique(result.preExisting, compareBatchTests(baseline, { failures: pending, passed: [], completed: [], elapsedMs: 0 }).preExisting);
    // A same-file registration takes precedence, including registrations
    // recovered by the focused report when the full native sample aborted.
    const nativeNames = new Set(baseline.registered?.map(namesakeIdentity));
    const nativeAbsent = new Set(baseline.absent?.map(recordedIdentity));
    const completed = new Set(baseline.completed);
    addUnique(result.preExisting, pending.filter(site => !nativeNames.has(namesakeIdentity(site))
      && (completed.has(site.file) || nativeAbsent.has(recordedIdentity(site)))
      && baseline.failures.some(other => other.kind === "test" && other.file !== site.file && other.name === site.name)));
    const absent = pending.filter(site => !result.preExisting.includes(site)
      && nativeAbsent.has(recordedIdentity(site)));
    for (const row of state.rows.filter(row => row.status === "clean")) {
      const changed = new Set(git(state.work, ["diff", "--name-only", "-z", row.reviewBase, row.head, "--"]).split("\0"));
      const owned = absent.filter(site => changed.has(site.file));
      if (!owned.length) continue;
      const files = [...new Set(owned.map(site => site.file))];
      const before = await this.testSubject({ ...state, base: row.reviewBase }, files, undefined, false, { sites: owned, only: true });
      const after = await this.testSubject({ ...state, base: row.head }, files, undefined, false, { sites: owned, only: true });
      for (const test of owned) {
        // Occurrences are local to each tree. Two independent additions can
        // both be occurrence 0 at their reviewed heads and become 0/1 when
        // merged. Inventory growth identifies every contributing member for
        // that namesake group without equating those tree-local ordinals.
        const count = (run: BatchTestRun) => run.registered?.filter(site => namesakeIdentity(site) === namesakeIdentity(test)).length ?? 0;
        if (!before.absent?.some(site => recordedIdentity(site) === recordedIdentity(test))
          || count(after) <= count(before)) continue;
        let entry = result.added.find(entry => recordedIdentity(entry.test) === recordedIdentity(test));
        if (!entry) result.added.push(entry = { test, prs: [] });
        entry.prs.push(row.number);
      }
    }
    return result;
  }

  private async validateTests(state: RunState, validation: Validation, plan: GatePlan): Promise<boolean> {
    const detectors = this.detectors(state, validation, plan.detectors!);
    const files = [...new Set(detectors.flatMap(detector => Object.keys(detector.corpus)))];
    // Native main only: candidate-only files and assertions have no baseline
    // observations. This sample has no lifetime beyond this candidate tuple.
    const baseline = await this.testSubject(state, files);
    const ensureUsable = (sample: BatchTestRun) => {
      // Complete duplicate-name inventories go through registration matching.
      if (state.selected && sample.failures.some(site => site.name === INCOMPLETE_FILE || (site.ambiguous && !sample.completed.includes(site.file))
        || site.name.startsWith("<runner exit "))) throw new Error("Incomplete or ambiguous batch test evidence");
      return sample;
    };
    const inventory = { candidate: validation.candidate, baseline, decisions: validation.decisions, refusal: undefined as string | undefined };
    (state.testInventories ??= []).push(inventory);
    this.save(state);
    const prs = validation.candidate.prs.map(pr => pr.number);
    try {
      ensureUsable(baseline);
      for (const detector of detectors) {
        const candidate = ensureUsable(await this.testSample(state.work, Object.keys(detector.corpus), detector.corpus));
        const index = validation.decisions.length;
        const decision = await attributeBatchTests(baseline, candidate, prs,
          files => this.testSample(state.work, files, detector.corpus).then(ensureUsable),
          (removed, files, sites) => this.testSubject(state, files, removed, detector.corpus, { sites }),
          sites => this.testSubject(state, [...new Set(sites.map(site => site.file))], undefined, false, { sites, only: true }), {
            halve: !!state.selected,
            memberTests: sites => this.memberTests(state, baseline, sites),
            record: decision => { validation.decisions[index] = decision; this.save(state); },
          });
        for (const entry of decision.attributed) state.attributionLog.push({ ...entry, candidate: validation.candidate, source: detector.source });
        this.save(state);
        if (decision.attributed.length) return false;
        if (decision.uncompared?.length) throw new Error("Native main could not establish test identity");
      }
      return true;
    } catch (error) {
      inventory.refusal = error instanceof Error ? error.message : String(error);
      this.save(state);
      throw error;
    }
  }

  /** Every diagnostic the gate reports is tracked: independent failures in
   * different members each halve to their own culprit over shared probes, and
   * the combined survivors are validated once after all culprits leave. */
  private async isolateDiagnostics(state: RunState, gate: Gate, initial: CommandResult): Promise<AttributionRecord[]> {
    // Infrastructure exits and unrelated errors provide no evidence against
    // these diagnostics. Never put raw compiler or scanner output in PR text.
    const signatures = (result: CommandResult): Set<string> => {
      if (!result.code) return new Set();
      if (gateCannotRun(gate, result) || (result.code !== 1 && !(gate.id === "tsc" && result.code === 2))) {
        throw new Error(gate.id + " probe unavailable");
      }
      const pattern = gate.id === "tsc" ? /^.*error TS\d+: .+$/gm
        : gate.id === "eslint" ? /^.+:\d+:\d+ [^ ]+: .+$/gm : /^(?:commit_content|commit_message|merge_boundary): .+$/gm;
      const lines = result.output.match(pattern) ?? [];
      if (!lines.length || lines.some(line => /configuration_error|inspection_error|tool_unavailable|range unreadable/.test(line))) {
        throw new Error("Unrecognized " + gate.id + " diagnostic");
      }
      return new Set(lines.map(line => gate.id === "privacy" ? line.replace(/: [a-f0-9]{12} /, ": ") : line));
    };
    const confirmed = signatures(initial);
    const repeated = signatures(await this.gateCommand(state.work, gate));
    if (repeated.size !== confirmed.size || [...repeated].some(line => !confirmed.has(line))) throw new Error("Local diagnostic did not repeat");
    const candidate = candidateOf(state);
    const members = candidate.prs.map(pr => pr.number);
    // One detached subject per member set reports every diagnostic at once.
    const samples = new Map<string, Promise<Set<string>>>();
    const sample = (removed: number[]) => {
      const key = JSON.stringify([...removed].sort((a, b) => a - b));
      let run = samples.get(key);
      if (!run) samples.set(key, run = this.subject(state, removed, work => this.gateCommand(work, gate)).then(result => {
        const found = signatures(result);
        if ([...found].some(line => !confirmed.has(line))) throw new Error("Different diagnostic during " + gate.id + " probe");
        return found;
      }));
      return run;
    };
    const entries: AttributionRecord[] = [];
    for (const diagnostic of confirmed) {
      const entry: AttributionRecord = { candidate, source: gate.id, diagnostic, prs: [], reason: "isolated local diagnostic",
        test: fileFault(gate.id, createHash("sha256").update(diagnostic).digest("hex")), confirmation: ["fail"], removals: [] };
      const probe = async (kept: number[]): Promise<"pass" | "fail"> => {
        const removed = members.filter(pr => !kept.includes(pr));
        const outcome = (await sample(removed)).has(diagnostic) ? "fail" : "pass";
        entry.removals.push({ removed, outcome });
        return outcome;
      };
      if (await probe([]) !== "pass") throw new Error("Baseline fails " + gate.id);
      entry.prs = await halveMembers(members, probe);
      entries.push(entry);
    }
    return entries;
  }

  private async dropLocal(state: RunState, evidence: AttributionRecord[]) {
    this.assertCandidate(state);
    for (const row of state.rows) {
      const failures = evidence.filter(entry => entry.prs.includes(row.number));
      if (!failures.length) continue;
      row.status = "culprit";
      row.culpritSource = "local bisection";
      row.detail = failures.map(({ test }) => [test.file, test.suite, test.name, test.occurrence ?? 0].join(" > ")).join(", ");
    }
    this.revalidate(state);
    await this.rebuild(state);
    return state;
  }

  async gate(options?: { browser?: boolean }): Promise<RunState> {
    const state = this.read();
    if (state.landingIncident) throw new Error(state.landingIncident);
    if (state.mergeIntent) throw new Error("Resume land to reconcile the recorded merge attempt before local validation");
    if (state.revalidationExhausted) throw new Error("Membership revalidation required more than three times");
    if (state.selected && state.landed) return state;
    this.assertCandidate(state);
    if (state.selected) {
      this.verifyHandoffs(state.handoffs ?? []);
      if (!membershipOf(state).length || validationMatches(state)) return state;
    }
    if (options) state.browser = options.browser === true;
    while (true) {
      // Nothing from an earlier iteration can certify this tuple. The only
      // durable evidence is a receipt written after every gate completes.
      this.invalidate(state);
      const plan = gatePlan(state.work, { profile: "batch", subject: state.tip, base: state.base, detectorBrowser: state.browser,
        reviewed: state.rows.map(row => ({ number: row.number, base: row.reviewBase, head: row.head })) });
      state.gates = batchCommands(plan);
      this.save(state);
      const validation: Validation = { candidate: candidateOf(state), tip: state.tip, members: membershipOf(state), carried: [], decisions: [], notApplicable: [] };
      for (const gate of state.gates) {
        if (gate.id === "tests") continue;
        const result = await this.gateCommand(state.work, gate);
        if (!result.code) continue;
        if (gateCannotRun(gate, result)) throw new Error(`${gate.id} gate cannot run; batch not gated`);
        if (state.selected) {
          const evidence = await this.isolateDiagnostics(state, gate, result);
          state.attributionLog.push(...evidence);
          return this.dropLocal(state, evidence);
        }
        const row = await this.culprit(state, gate);
        state.attributionLog.push({ test: { file: gate.id, suite: "local gate", name: "failed", kind: "error" },
          prs: [row.number], reason: "local diagnostic only", confirmation: [], removals: [], candidate: candidateOf(state), source: "local gate" });
        this.save(state);
        return state;
      }
      const start = state.attributionLog.length;
      const testsPassed = await this.validateTests(state, validation, plan);
      if (!testsPassed) return state.selected ? this.dropLocal(state, state.attributionLog.slice(start)) : state;
      // Heads can move while a gate runs. The snapshot remains reviewed, but
      // this tuple is void when any member becomes ineligible.
      this.assertTip(state);
      if (!sameCandidate(validation.candidate, candidateOf(state))) throw new Error("Candidate changed during validation");
      state.gated = validation;
      this.recordStageGate(state);
      this.save(state);
      if (await this.refresh(state) && !state.gated && !state.selected) continue;
      return state;
    }
  }

  /** A bare number names an issue of the batch PR's own repository, so any
   * other repository stays in the reference. */
  private body(state: RunState, repository: string): string {
    const rows = state.rows.filter((row) => row.status === "clean");
    const issues = [...new Set(rows.flatMap((row) => row.view.closingIssuesReferences.map((issue) => {
      if (!issue.repository) throw new Error(`Closing issue #${issue.number} has no recorded repository`);
      const issueRepository = issue.repository.toLowerCase();
      return issueRepository === repository.toLowerCase() ? `#${issue.number}` : `${issueRepository}#${issue.number}`;
    })))];
    return ["Reviewed patches, one commit per pull request.", ...rows.map((row) => `- #${row.number} at ${row.head}`),
      "", ...issues.map((issue) => `Closes ${issue}`),
      ...testDecisionReport(state.testInventories?.flatMap(inventory => inventory.decisions) ?? state.gated?.decisions ?? [], state.attributionLog),
      ...hostedAttributionReport(state)].join("\n");
  }

  /** A batch built before commit messages dropped closing keywords can still
   * carry one its member no longer has. */
  private assertCommitReferences(state: RunState, repository: string): void {
    const allowed = new Set(state.rows.filter(row => row.status === "clean").flatMap(row =>
      row.view.closingIssuesReferences.map(issue => `${issue.repository}#${issue.number}`.toLowerCase())));
    const messages = git(state.work, ["log", "--format=%B", `${state.base}..${state.tip}`]);
    for (const [, , named, number] of messages.matchAll(CLOSING_REFERENCE)) {
      const issue = `${named ?? repository}#${number}`.toLowerCase();
      if (!allowed.has(issue)) throw new Error(`A batch commit closes ${issue}, which no member closes now. Build a fresh batch; nothing merged.`);
    }
  }

  private async trustedPrivacy(state: RunState, args: string[], candidate = state.work, base = state.base, publication = false): Promise<CommandResult> {
    const trustedWork = join(dirname(this.stateFile), `privacy-main-${randomUUID()}`);
    const stateDir = mkdtempSync(join("/var/tmp", "merge-privacy-state-"));
    let worktreeAdded = false;
    try {
      git(state.work, ["worktree", "add", "--detach", trustedWork, base]);
      worktreeAdded = true;
      recordWorktreeProvenance(trustedWork, { creator: "merge-batch", id: state.branch });
      const modules = join(this.repo, "node_modules");
      if (existsSync(modules)) symlinkSync(modules, join(trustedWork, "node_modules"), "dir");
      const catalog = join(trustedWork, "scripts/privacy-known-value-fingerprints.json");
      const command = ["bun", "scripts/privacy-publication-gate.ts", "--repository", candidate, "--base", base, ...args];
      const env: NodeJS.ProcessEnv = { ...isolatedEnvironment(stateDir, process.env), LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: catalog };
      if (publication && state.selected) {
        // The machine wrapper locates gate-slot from its cwd and the
        // temperature helper from HOME. Restore isolation inside its slot.
        return gateVerdict("privacy", await this.run(this.repo, [join(homedir(), ".local/bin/delegatus-heavy"), "env", "-C", trustedWork,
          "HOME=" + env.HOME, ...command], { ...env, HOME: homedir() }));
      }
      return await this.gateRun(trustedWork, "privacy", command, env);
    } finally {
      try {
        if (worktreeAdded) git(state.work, ["worktree", "remove", "--force", trustedWork]);
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    }
  }

  private async existingBatch(state: RunState, repository: string) {
    const rows = JSON.parse(await this.gh(["pr", "list", "--repo", repository, "--head", state.branch,
      "--base", "main", "--state", "open", "--limit", "2",
      "--json", "number,url,state,baseRefName,headRefName,headRefOid,isCrossRepository"]));
    if (Array.isArray(rows) && rows.length === 0) return null;
    const pr = rows?.[0];
    if (!Array.isArray(rows) || rows.length !== 1 || pr?.state !== "OPEN" || pr.isCrossRepository !== false
      || pr.baseRefName !== "main" || pr.headRefName !== state.branch || pr.headRefOid !== state.tip
      || typeof pr.url !== "string") {
      throw new Error("Cannot verify existing batch PR");
    }
    const reference = batchReference(repository, pr.url);
    if (pr.number !== reference.number) throw new Error("Cannot verify existing batch PR");
    return reference;
  }

  private async publish(state: RunState, repository: string): Promise<boolean> {
    this.assertCandidate(state);
    this.requireGate(state);
    const title = mergeBatchTitle(state.rows.filter((row) => row.status === "clean").map((row) => row.number));
    const bodyFile = join(dirname(this.stateFile), "merge-batch-body.md");
    const body = this.body(state, repository);
    writeFileSync(bodyFile, body, { mode: 0o600 });
    // Recheck the exact candidate and public body with the pinned main scanner
    // immediately before any push or PR edit.
    const candidatePrivacy = await this.trustedPrivacy(state, ["--check-commits", "--require-known-values"], state.work, state.base, true);
    if (candidatePrivacy.code) throw new Error(`Batch failed the trusted publication gate: ${redactBounded(candidatePrivacy.output, 4_000)}\nReturn the finding to its pull request, then build a fresh batch.`);
    const bodyPrivacy = await this.trustedPrivacy(state, ["--require-known-values", "--paths", bodyFile], state.work, state.base, true);
    if (bodyPrivacy.code) throw new Error(`Batch PR body failed the publication gate: ${redactBounded(bodyPrivacy.output, 4_000)}\nReturn the finding to its pull request, then build a fresh batch.`);
    await this.assertMachineForgePrincipal(repository);
    if (await this.refresh(state) || this.body(state, repository) !== body) return false;
    this.assertCandidate(state);
    await this.checkSelected(state, repository);
    this.assertReleased(state, repository);
    this.requireGate(state);
    this.assertTip(state);
    const recovering = !!state.published && !state.batch;
    if (state.published !== state.tip || !state.batch) {
      const push = ["push", ...(state.published ? [`--force-with-lease=refs/heads/${state.branch}:${state.published}`] : []),
        "origin", `${state.tip}:refs/heads/${state.branch}`];
      // Main's trusted scanner has already checked the exact candidate and body.
      try { git(state.work, push, undefined, { ...process.env, LLV_SKIP_HOOKS: "1" }); }
      catch (error) {
        // Main or a member can move between the refresh above and the push. The
        // stage guard then stops it, and the rebuilt tip is pushed instead.
        if (await this.refresh(state)) return false;
        throw error;
      }
      state.published = state.tip;
      this.save(state);
      // Before the batch PR's own runs queue, free the runners its members hold.
      await this.cancelLaneRuns(state, repository);
      await this.assertMachineForgePrincipal(repository);
      if (await this.refresh(state) || this.body(state, repository) !== body) return false;
    }
    this.assertCandidate(state);
    // A previous create may have succeeded before its response was saved.
    if (recovering) state.batch = await this.existingBatch(state, repository);
    this.assertReleased(state, repository);
    if (state.batch) {
      await this.gh(["pr", "edit", String(state.batch.number), "--title", title, "--body-file", bodyFile]);
    } else {
      const output = await this.gh(["pr", "create", "--base", "main", "--head", state.branch, "--title", title, "--body-file", bodyFile]);
      const urls = output.split("\n").map(line => line.trim()).filter(line => /^https?:\/\//i.test(line));
      if (urls.length !== 1) throw new Error("Invalid batch PR URL");
      state.batch = batchReference(repository, urls[0]!);
    }
    this.save(state);
    return true;
  }

  /** Cancel what the members' own branches still run for the heads this batch
   * carries: the batch PR runs the full matrix on all of them at once, and
   * lane runs queued ahead of it held its required checks back. Best effort:
   * a refusal (a run that finished meanwhile) is recorded and never stops the
   * publication. */
  private async cancelLaneRuns(state: RunState, repository: string): Promise<void> {
    const lanes: LaneRunCancellation["lanes"] = [];
    for (const row of state.rows.filter(row => row.status === "clean")) {
      const lane = { branch: row.view.headRefName, head: row.head };
      const entry: LaneRunCancellation["lanes"][number] = { number: row.number, head: row.head, cancelled: [], notCancelled: [] };
      lanes.push(entry);
      let runs: WorkflowRun[];
      try {
        const output = await this.gh(["api", `repos/${repository}/actions/runs?branch=${encodeURIComponent(lane.branch)}&head_sha=${lane.head}&per_page=100`,
          "--paginate", "--jq", ".workflow_runs[] | {id,status,path,head_sha,head_branch}"]);
        runs = output.split("\n").filter(Boolean).map(line => JSON.parse(line) as WorkflowRun);
      } catch { entry.unread = true; continue; }
      for (const id of laneRunsToCancel(runs, lane)) {
        try {
          await this.gh(["api", `repos/${repository}/actions/runs/${id}/cancel`, "-X", "POST"]);
          entry.cancelled.push(id);
        } catch { entry.notCancelled.push(id); }
      }
    }
    state.laneRunCancellations = [...state.laneRunCancellations ?? [], { tip: state.tip, at: this.now(), lanes }].slice(-MAX_MAIN_REFRESHES - 1);
    this.save(state);
  }

  private async refresh(state: RunState): Promise<boolean> {
    const clean = state.rows.filter(row => row.status === "clean");
    const unchanged = await Promise.all(clean.map(row => this.unchanged(row)));
    const moved = clean.filter((_row, index) => !unchanged[index]);
    git(state.work, ["fetch", "origin", "main"]);
    const base = git(state.work, ["rev-parse", "origin/main"]);
    if (base === state.base && !moved.length) return false;

    this.assertCandidate(state);
    const receipt = state.gated;
    const gatedTip = state.tip;
    const history = state.validationHistory;
    const members = membershipOf(state);
    const carry = validationMatches(state);
    for (const row of moved) row.status = "head-moved";
    state.base = base;
    if (moved.length) this.revalidate(state);
    // Reclassify against the original reviewed patches, including clean rebases.
    await this.rebuild(state, moved.length ? undefined : members);
    if (receipt && carry && sameMembership(members, membershipOf(state))) {
      const carried = [...receipt.carried ?? []];
      if (carried.length >= MAX_REQUIRED_CHECK_POLLS) throw new Error("Main refresh history reached the polling bound");
      carried.push({ main: state.base, tip: state.tip, at: this.now() });
      state.gated = { ...receipt, carried };
      state.validationHistory = history;
      this.recordStageGate(state, gatedTip);
      this.save(state);
    }
    return true;
  }

  private async traceRequiredFailure(state: RunState, repository: string, required: RequiredCheck[], checks: Check[]): Promise<void> {
    const red = required.filter(check => requiredVerdict([check], checks) === "red");
    const clean = state.rows.filter(row => row.status === "clean");
    const memberChecks = new Map<number, Check[]>();
    for (const row of clean) {
      // gh reads the head and its rollup in the same PR query. A new head's
      // results supply no evidence about the reviewed commit.
      const view = JSON.parse(await this.gh(["pr", "view", String(row.number), "--json", "number,headRefOid,statusCheckRollup"])) as {
        number: number; headRefOid: string; statusCheckRollup?: Check[];
      };
      if (view.number !== row.number) throw new Error("Invalid member check response; nothing merged");
      if (view.headRefOid === row.head) memberChecks.set(row.number, [
        ...(view.statusCheckRollup ?? []), ...await this.checkRuns(repository, row.head),
      ]);
    }

    const evidence: HostedAttribution[] = [];
    const unresolved: string[] = [];
    for (const requiredCheck of red) {
      const name = requiredName(requiredCheck);
      const matching = clean.filter(row => requiredVerdict([requiredCheck], memberChecks.get(row.number) ?? []) === "red").map(row => row.number);
      if (matching.length) evidence.push({ candidate: candidateOf(state), tip: state.tip, check: name, prs: matching, source: "reviewed head" });
      else {
        const diagnostic = await this.privacyCulprits(state, clean, requiredCheck, checks);
        if (name.startsWith("privacy")) evidence.push({ candidate: candidateOf(state), tip: state.tip, check: name, prs: diagnostic, source: "privacy diagnostic" });
        unresolved.push(name);
      }
    }
    if (evidence.length) state.hostedAttribution = [...state.hostedAttribution ?? [], ...evidence];
    this.save(state);
    if (await this.refresh(state)) return;
    if (unresolved.length) {
      throw new Error(`Cannot attribute red required checks on ${state.tip}: ${unresolved.join(", ")}; nothing merged`);
    }

    this.assertCandidate(state);
    for (const row of clean) {
      const attributed = evidence.filter(entry => entry.prs.includes(row.number));
      if (!attributed.length) continue;
      row.status = "culprit";
      row.culpritSource = "required check";
      row.detail = attributed.map(entry => `${entry.check}: failed on unchanged reviewed head`).join("; ");
    }
    this.revalidate(state);
    await this.rebuild(state);
  }

  /** GitHub's PR rollup omits the numeric App identity needed by branch
   * protection. Read check runs by immutable commit SHA; REST exposes app.id. */
  private async checkRuns(repository: string, sha: string): Promise<Check[]> {
    const output = await this.gh(["api", `repos/${repository}/commits/${sha}/check-runs?per_page=100`, "--paginate", "--jq",
      '.check_runs[] | {name,status,conclusion,detailsUrl:.details_url,app_id:.app.id}']);
    return output.split("\n").filter(Boolean).map(line => JSON.parse(line) as Check);
  }

  private async privacyCulprits(state: RunState, rows: BatchRow[], required: RequiredCheck, checks: Check[]): Promise<number[]> {
    const name = requiredName(required);
    if (!name.startsWith("privacy")) return [];
    const culprits = new Set<number>();
    for (const check of checks.filter(entry => matchesRequired(required, entry) && requiredVerdict([required], [entry]) === "red")) {
      const run = /\/actions\/runs\/(\d+)/.exec(check.detailsUrl ?? "");
      if (!run) return [];
      const log = await this.gh(["run", "view", run[1]!, "--log-failed"]);
      const attributed = noticePrs(log, rows, (path, line) => {
        if (path.startsWith("/") || path.split("/").includes("..")) return undefined;
        try {
          const blame = git(state.work, ["blame", "--line-porcelain", "-L", `${line},${line}`, "--", path]);
          return /^([a-f0-9]{40})\s/.exec(blame)?.[1];
        } catch { return undefined; }
      });
      if (!attributed.length) return [];
      for (const number of attributed) culprits.add(number);
    }
    return [...culprits];
  }

  private async votes(repository: string, number: number, decision: unknown, head?: string) {
    const reviews = await this.gh(["api", `repos/${repository}/pulls/${number}/reviews?per_page=100`, "--paginate", "--jq",
      '.[] | {reviewer: .user.login, isBot: (.user.type == "Bot"), state, commit_id} | @json']);
    return reviewVotes(decision, reviews, head);
  }

  private async reviewMembers(state: RunState, repository: string): Promise<BatchRow[]> {
    const blocked: BatchRow[] = [];
    for (const row of state.rows.filter(row => row.status === "clean")) {
      const view = await this.view(row.number);
      if ((await this.votes(repository, row.number, view.reviewDecision)).blocked) {
        blocked.push(row);
      }
    }
    return blocked;
  }

  // Read the destination and all contributing PRs in one forge round trip.
  // GitHub's merge mutation accepts a precondition only on the batch head.
  private async landingSnapshot(state: RunState, repository: string): Promise<LandingSnapshot> {
    const [owner, name] = repository.split("/");
    const clean = state.rows.filter(row => row.status === "clean");
    const fields = "number state isDraft baseRefName headRefName headRefOid";
    const members = clean.map(row => `p${row.number}: pullRequest(number:${row.number}) { ${fields} }`);
    const query = `query LandingSnapshot($owner:String!,$name:String!) { repository(owner:$owner,name:$name) {
      main: ref(qualifiedName:"refs/heads/main") { target { oid } }
      batch: pullRequest(number:${state.batch!.number}) { ${fields} body mergeCommit { oid } }
      ${members.join("\n")} } }`;
    const response = JSON.parse(await this.gh(["api", "graphql", "--hostname", "github.com", "-f", `owner=${owner}`, "-f", `name=${name}`,
      "-f", `query=${query}`, "--jq", ".data.repository"])) as Record<`p${number}`, LandingPull> & {
        batch: LandingSnapshot["batch"]; main: { target: { oid: string } } | null;
      };
    if (response?.batch?.number !== state.batch!.number) throw new Error("Cannot verify batch PR at merge boundary");
    const main = response.main?.target?.oid;
    if (!main || !/^[a-f0-9]{40}$/.test(main)) throw new Error("Cannot verify main at merge boundary");
    return { main, batch: response.batch, members: clean.map(reviewed => {
      const current = response[`p${reviewed.number}`];
      if (current?.number !== reviewed.number || !/^[a-f0-9]{40}$/.test(current.headRefOid)) {
        throw new Error(`Cannot verify member #${reviewed.number} at merge boundary`);
      }
      return { reviewed, current };
    }) };
  }

  async land(): Promise<RunState> {
    const state = this.read();
    if (state.landingIncident) throw new Error(state.landingIncident);
    if (state.landed) { await this.closeOriginals(state); return state; }
    if (state.revalidationExhausted) throw new Error("Membership revalidation required more than three times");
    this.assertCandidate(state);
    const unverified = state.rows.find(row => row.status === "culprit" && !["commit attribution", "required check", "human review"].includes(row.culpritSource ?? "")
      && !(state.selected && row.culpritSource === "local bisection" && state.attributionLog.some(entry =>
        entry.prs.includes(row.number) && entry.candidate.prs.some(pr => pr.number === row.number && pr.head === row.head)
        && entry.confirmation.includes("fail")
        && entry.removals.some(sample => sample.outcome === "fail" && !sample.removed.includes(row.number)
          && sample.removed.length === entry.candidate.prs.length - 1)
        && (entry.reason === "member-specific: adds the failing test" || entry.removals.some(sample =>
          sample.outcome === "pass" && sample.removed.length === entry.candidate.prs.length)))));
    if (unverified) throw new Error(`Exclusion of #${unverified.number} has no verified source. Reconcile any published PR, then build the original reviewed list in a fresh TMPDIR.`);
    const repository = await this.repository();
    if (state.mergeIntent === state.tip && state.batch) {
      const snapshot = await this.landingSnapshot(state, repository);
      if (snapshot.batch.state === "MERGED") return this.recordLanding(state, snapshot);
      if (snapshot.batch.state !== "OPEN" || snapshot.batch.baseRefName !== "main" || snapshot.batch.headRefOid !== state.tip) {
        throw new Error("Recorded merge attempt has an unexpected PR state, destination or head. Inspect the batch PR.");
      }
      throw new Error("Recorded merge attempt is still open. Inspect the batch PR and resume land after GitHub confirms the merge.");
    }
    this.requireGate(state);
    const required = await this.requiredChecks(repository);
    let corrected: string | undefined;
    while ((state.landPolls ?? 0) < MAX_REQUIRED_CHECK_POLLS) {
      state.landPolls = (state.landPolls ?? 0) + 1;
      this.save(state);
      this.requireGate(state);
      const clean = state.rows.filter((row) => row.status === "clean");
      if (!clean.length) {
        if (state.batch) await this.gh(["pr", "close", String(state.batch.number), "--comment", "Batch empty after attribution; nothing merged."]);
        state.landed = true; this.save(state); return state;
      }
      if (await this.refresh(state)) continue;
      await this.assertMachineForgePrincipal(repository);
      if (state.published !== state.tip || !state.batch) {
        if (!await this.publish(state, repository)) continue;
      }
      const view = JSON.parse(await this.gh(["pr", "view", String(state.batch!.number), "--json", BATCH_FIELDS])) as {
        state: string; baseRefName: string; headRefName: string; headRefOid: string; body?: string;
        mergeStateStatus: string; statusCheckRollup: Check[]; reviewDecision?: string | null;
      };
      if (view.headRefOid !== state.tip || view.state !== "OPEN" || view.baseRefName !== "main" || view.headRefName !== state.branch) {
        throw new Error("Batch PR changed outside this run");
      }
      if (view.mergeStateStatus === "BEHIND") {
        if (!await this.refresh(state)) await this.sleep();
        continue;
      }
      // The published body decides what GitHub closes. It can predate this run
      // (an older version wrote bare numbers) or a member's edited references.
      const closes = closingLines(this.body(state, repository));
      if (closingLines(view.body) !== closes) {
        if (corrected === closes) throw new Error("Batch PR body does not carry its members' closing references; nothing merged");
        if (await this.publish(state, repository)) corrected = closes;
        continue;
      }
      const checkRuns = await this.checkRuns(repository, state.tip);
      const checks = [...(view.statusCheckRollup ?? []), ...checkRuns];
      const verdict = requiredVerdict(required, checks);
      if (verdict === "red") { await this.traceRequiredFailure(state, repository, required, checks); continue; }
      if (verdict === "green" && ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(view.mergeStateStatus)) {
        const blocked = await this.reviewMembers(state, repository);
        if (blocked.length) {
          if (await this.refresh(state)) continue;
          this.assertCandidate(state);
          // All review reads succeeded. Persist removals, invalidation and
          // their cap charge together before the rebuild can await.
          for (const row of blocked) {
            row.status = "culprit"; row.culpritSource = "human review"; row.detail = "review: human change request outstanding";
          }
          this.revalidate(state);
          await this.rebuild(state); continue;
        }
        if ((await this.votes(repository, state.batch!.number, view.reviewDecision)).blocked) {
          throw new Error("Batch review: human change request outstanding; nothing merged");
        }
        // Refresh the whole member set concurrently at the merge boundary.
        // The subsequent batch PR read verifies its destination after those awaits.
        await this.assertMachineForgePrincipal(repository);
        if (await this.refresh(state)) continue;
        const readMemberSnapshot = async () => Promise.all(state.rows.filter(row => row.status === "clean").map(async row => {
          const view = JSON.parse(await this.gh(["pr", "view", String(row.number), "--json", "number,headRefOid"])) as { number: number; headRefOid: string };
          if (view.number !== row.number) throw new Error("Invalid final member snapshot; nothing merged");
          return [row, view.headRefOid] as const;
        }));
        const memberSnapshot = await readMemberSnapshot();
        const confirmedMemberSnapshot = await readMemberSnapshot();
        if (memberSnapshot.some(([row, head]) => head !== row.head)
          || confirmedMemberSnapshot.some(([row, head]) => head !== row.head)) {
          if (await this.refresh(state)) continue;
          throw new Error("Member head changed at merge boundary; nothing merged");
        }
        const finalView = JSON.parse(await this.gh(["pr", "view", String(state.batch!.number), "--json", BATCH_FIELDS])) as {
          state: string; baseRefName: string; headRefName: string; headRefOid: string;
        };
        if (finalView.state !== "OPEN" || finalView.baseRefName !== "main" || finalView.headRefName !== state.branch || finalView.headRefOid !== state.tip) {
          throw new Error("Batch destination or head changed at merge boundary; nothing merged");
        }
        this.assertCandidate(state);
        await this.checkSelected(state, repository);
        this.requireGate(state);
        const references = await Promise.all(clean.map(row => this.closingReferences(row.number)));
        clean.forEach((row, index) => { row.view.closingIssuesReferences = references[index]!; });
        const before = await this.landingSnapshot(state, repository);
        // The next pass corrects the body, or refuses.
        if (closingLines(before.batch.body) !== closingLines(this.body(state, repository))) continue;
        if (before.batch.state !== "OPEN" || before.batch.isDraft || before.batch.baseRefName !== "main"
          || before.batch.headRefName !== state.branch || before.batch.headRefOid !== state.tip) {
          throw new Error("Batch destination or head changed at merge boundary; nothing merged");
        }
        if (before.main !== state.base || before.members.some(({ reviewed, current }) => current.state !== "OPEN"
          || current.isDraft || current.baseRefName !== "main" || current.headRefName !== reviewed.view.headRefName || current.headRefOid !== reviewed.head)) {
          if (await this.refresh(state)) continue;
          throw new Error("Base or member changed at merge boundary; nothing merged");
        }
        // The patch chain was verified before the read and is immutable at
        // this SHA. Only the local checkout can have changed during the await.
        this.assertTip(state);
        this.assertCommitReferences(state, repository);
        this.assertReleased(state, repository);
        state.mergeIntent = state.tip; this.save(state);
        try {
          await this.gh(["api", `repos/${repository}/pulls/${state.batch!.number}/merge`, "--hostname", "github.com",
            "--include", "-X", "PUT", "-f", "merge_method=rebase", "-f", `sha=${state.tip}`]);
        } catch (error) {
          // A definitive refusal survives even if the following read fails.
          if (error instanceof MergeRefused) {
            delete state.mergeIntent;
            this.save(state);
          }
          const outcome = await this.landingSnapshot(state, repository);
          if (outcome.batch.state === "MERGED") return this.recordLanding(state, outcome);
          if (!(error instanceof MergeRefused)) {
            throw new Error("Merge outcome unknown. Resume land to reconcile the recorded attempt.", { cause: error });
          }
          if (outcome.batch.state !== "OPEN" || outcome.batch.baseRefName !== "main" || outcome.batch.headRefOid !== state.tip) throw error;
          if (await this.refresh(state)) continue;
          throw error;
        }
        return this.recordLanding(state, await this.landingSnapshot(state, repository));
      }
      await this.sleep();
    }
    throw new Error("Required checks did not settle within the polling bound");
  }

  private async recordLanding(state: RunState, { batch: merged, members }: LandingSnapshot): Promise<RunState> {
    const clean = state.rows.filter((row) => row.status === "clean");
    // GitHub rebases identities and SHAs; map the contiguous landed chain
    // from the batch mergeCommit, verifying every original patch again.
    if (merged.state !== "MERGED" || !merged.mergeCommit?.oid) throw new Error("Batch merge did not settle. Resume land to reconcile the recorded attempt.");
    const moved = members.filter(({ reviewed, current }) => current.headRefOid !== reviewed.head);
    if (merged.baseRefName !== "main" || merged.headRefName !== state.branch || merged.headRefOid !== state.tip || moved.length) {
      state.landingIncident = `GitHub merged batch #${merged.number} into ${merged.baseRefName} at ${merged.mergeCommit.oid}. `
        + (moved.length ? `Member heads changed: ${moved.map(({ reviewed, current }) => `#${reviewed.number} ${reviewed.head} -> ${current.headRefOid}`).join(", ")}. `
          : "The merged PR destination or head differs from the verified batch. ")
        + "Inspect the landed changes before closing originals or starting another batch.";
      this.save(state);
      throw new Error(state.landingIncident);
    }
    git(state.work, ["fetch", "origin", "main"]);
    const tip = merged.mergeCommit.oid;
    git(state.work, ["merge-base", "--is-ancestor", tip, "origin/main"]);
    const commits = git(state.work, ["rev-list", "--first-parent", "--max-count", String(clean.length), tip]).split("\n").reverse();
    for (let index = 0; index < clean.length; index++) {
      const sha = commits[index]!;
      if (patchId(state.work, `${sha}^`, sha) !== clean[index]!.patch) throw new Error("Landed patch cannot be mapped to the original PR");
    }
    clean.forEach((row, index) => { row.status = "merged"; row.commit = commits[index]!; });
    state.landed = true; this.save(state);
    await this.closeOriginals(state);
    return state;
  }

  private async closeOriginals(state: RunState): Promise<void> {
    for (const row of state.rows.filter((row) => row.status === "merged" && row.detail !== "closed")) {
      // A moved original contains new work; its landing receipt stays in the
      // report, but that PR must remain open for its next review.
      if (!await this.unchanged(row)) { row.detail = "head moved after landing; original kept open"; this.save(state); continue; }
      await this.gh(["pr", "close", String(row.number), "--comment", `Landed on main as ${row.commit} through #${state.batch!.number}. ${state.batch!.url}`]);
      row.detail = "closed"; this.save(state);
    }
  }

  async resolve(number: number): Promise<RunState> {
    const state = this.read();
    if (!state.landed) throw new Error("Resolve deferred PRs only after the batch has landed or become empty");
    const row = state.rows.find((entry) => entry.number === number);
    if (!row || row.status !== "deferred") throw new Error("PR is not a deferred member of this batch");
    if (!await this.unchanged(row)) { row.status = "head-moved"; this.save(state); return state; }
    if (state.resolving && state.resolving.number !== number) throw new Error("Finish the current resolution first");
    if (row.resolution && state.resolving) {
      if (git(state.resolving.work, ["rev-parse", "HEAD"]) !== row.resolution) throw new Error("Resolution head changed outside this run");
      if (git(state.resolving.work, ["diff", "--name-only"])) throw new Error("Stage resolution repairs before continuing");
      if (git(state.resolving.work, ["diff", "--cached", "--name-only"])) {
        // This resolution has never been pushed. Original history and its
        // reviewed parent remain intact while the merger repairs its own work.
        this.identity(state.resolving.work);
        git(state.resolving.work, ["commit", "--amend", "--no-edit"]);
        row.resolution = git(state.resolving.work, ["rev-parse", "HEAD"]);
        this.save(state);
      }
      return this.finishResolution(state, row, state.resolving.work, state.resolving.main);
    }
    if (!state.resolving) {
      git(state.work, ["fetch", "origin", "main"]);
      const main = git(state.work, ["rev-parse", "origin/main"]);
      const root = mkdtempSync(join(dirname(this.stateFile), "merge-resolution-"));
      const work = join(root, "checkout");
      git(this.repo, ["worktree", "add", "--detach", work, row.head]);
      recordWorktreeProvenance(work, { creator: "merge-batch", id: state.branch });
      state.resolving = { number, work, main };
      this.save(state);
      try { git(work, ["merge", "--no-commit", "--no-ff", main]); }
      catch (error) {
        if (!git(work, ["diff", "--name-only", "--diff-filter=U"])) throw error;
        return state; // The merger agent stages its resolution, then calls again.
      }
    }
    const { work, main } = state.resolving;
    if (git(work, ["diff", "--name-only", "--diff-filter=U"])) return state;
    if (git(work, ["diff", "--name-only"])) throw new Error("Stage the resolved files before continuing");
    if (git(work, ["rev-parse", "HEAD"]) !== row.head) throw new Error("Resolution worktree head changed outside this run");
    if (!existsSync(git(work, ["rev-parse", "--git-path", "MERGE_HEAD"]))) {
      throw new Error("No merge resolution exists; the deferred patch needs a new implementation and review");
    }
    this.identity(work);
    const message = batchMessage(number, `Resolve main for ${row.view.title}`, "Return this resolution to independent review.", []);
    git(work, ["commit", "-F", "-"], message);
    row.resolution = git(work, ["rev-parse", "HEAD"]);
    this.save(state);
    return this.finishResolution(state, row, work, main);
  }

  private async finishResolution(state: RunState, row: BatchRow, work: string, main: string): Promise<RunState> {
    if (git(work, ["status", "--porcelain"])) throw new Error("Resolution is not clean");
    git(work, ["merge-base", "--is-ancestor", row.head, "HEAD"]);
    git(work, ["merge-base", "--is-ancestor", main, "HEAD"]);
    delete row.resolutionTests;
    this.save(state);
    for (const gate of localGateCommands(work, main, state.browser)) {
      if (gate.id === "tests") {
        const files = gate.args.slice(2).map(file => file.replace(/^\.\//, ""));
        // The batch's base may predate the main merged into this resolution.
        // Reuse its native subject and isolated per-file sampler at this main.
        const subject = { ...state, work, base: main };
        const baseline = await this.testSubject(subject, files);
        const candidate = await this.testSample(work, files, false);
        const comparison = await confirmBatchTests(baseline, candidate,
          files => this.testSample(work, files, false),
          sites => this.testSubject(subject, [...new Set(sites.map(site => site.file))], undefined, false, { sites, only: true }));
        row.resolutionTests = { main, tip: row.resolution!, files, ...comparison };
        this.save(state);
        if (comparison.confirmed.length) throw new Error("Resolution failed tests; no branch pushed");
        if (comparison.decision.uncompared?.length) throw new Error("Resolution test comparison incomplete; no branch pushed");
        continue;
      }
      const result = await this.gateCommand(work, gate, false);
      if (result.code) throw new Error(`Resolution failed ${gate.id}; no branch pushed`);
    }
    if (!await this.unchanged(row)) { row.status = "head-moved"; this.save(state); return state; }
    const repository = await this.repository();
    const remote = (await this.gh(["api", `repos/${repository}/pulls/${row.number}`, "--jq", ".head.repo.clone_url"])).trim();
    if (!remote || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/.test(remote)) throw new Error("PR branch repository unavailable");
    if (remote.toLowerCase().replace(/\.git$/, "") !== `https://github.com/${repository}`.toLowerCase()) {
      throw new Error("Resolution branch is outside origin; no branch pushed");
    }
    git(work, ["check-ref-format", `refs/heads/${row.view.headRefName}`]);
    git(work, ["fetch", "origin", `+refs/heads/${row.view.headRefName}:refs/remotes/origin/${row.view.headRefName}`]);
    // Explicit expected head plus normal push keeps this strictly fast-forward.
    const current = git(work, ["ls-remote", remote, `refs/heads/${row.view.headRefName}`]).split(/\s/)[0];
    if (current !== row.head) { row.status = "head-moved"; this.save(state); return state; }
    // The exact resolution passed the trusted main publication gates above.
    git(work, ["push", remote, `${row.resolution}:refs/heads/${row.view.headRefName}`], undefined,
      { ...process.env, LLV_SKIP_HOOKS: "1" });
    row.status = "needs-review";
    delete state.resolving;
    this.save(state);
    return state;
  }
}

function testDecisionReport(decisions: BatchTestDecision[], log: AttributionRecord[]): string[] {
  const describe = (site: TestSite) => `${site.file} > ${site.suite} > ${site.name}${site.occurrence ? ` [occurrence ${site.occurrence}]` : ""}`.replace(/[\r\n]/g, " ");
  const existing = new Map(decisions.flatMap(decision => decision.preExisting).map(site => [recordedIdentity(site), site]));
  const intermittent = new Map(decisions.flatMap(decision => decision.intermittent).map(site => [recordedIdentity(site), site]));
  const uncompared = new Map(decisions.flatMap(decision => decision.uncompared ?? []).map(site => [recordedIdentity(site), site]));
  const unattributed = decisions.flatMap(decision => decision.unattributed ?? []);
  const attributed = log.filter(entry => !entry.stale), stale = log.filter(entry => entry.stale);
  const evidence = (entry: AttributionRecord) => `${entry.prs.map(number => `#${number}`).join(", ")}: ${entry.reason}: ${describe(entry.test)}; candidate failed; confirmations ${entry.confirmation.join(", ")}${entry.unreported ? ` (${entry.unreported} unreported)` : ""}; `
    + entry.removals.map(sample => `without ${sample.removed.map(number => `#${number}`).join(", ") || "none"}: ${sample.outcome}`).join("; ") + `; established on ${JSON.stringify(entry.candidate)} (${entry.source})`;
  return [
    "", "Pre-existing failures (permitted):", ...[...existing.values()].map(site => `- ${describe(site)}`),
    "", "Intermittent failures (permitted):", ...[...intermittent.values()].map(site => `- ${describe(site)}`),
    "", "Not compared (native main could not complete the file):", ...[...uncompared.values()].map(site => `- ${describe(site)}`),
    "", "Local failure attribution evidence:", ...attributed.map(entry => `- ${evidence(entry)}`),
    ...unattributed.length ? ["", "Unattributed failures (batch refused):", ...unattributed.map(entry => `- ${describe(entry.test)}: ${entry.reason}`)] : [],
    "", "Historical stale reviewed detectors (recorded by the former stale-copy policy):",
    ...stale.map(entry => `- ${evidence(entry)}`),
  ];
}

export function report(state: RunState): string {
  return ["| PR | Result |", "| --- | --- |", ...state.rows.map((row) => {
    const result = row.status === "merged" ? `merged ${row.commit}` : row.status === "needs-review" ? `needs-review ${row.resolution}`
      : row.status === "culprit" ? `culprit ${row.detail}` : row.status === "deferred" ? `needs-review pending resolution (${row.detail})`
      : row.status === "head-moved" ? "left: reviewed head moved or is ineligible" : "left: awaiting publication or required checks";
    return `| #${row.number} | ${result.replace(/[\r\n]/g, " ").replaceAll("|", "\\|")} |`;
  }), "", ...(state.selected ? ["Seat handoffs:", ...(state.handoffs ?? []).map(({ number, head, action }) => "#" + number + "@" + head + " " + action),
    membershipOf(state).length && !validationMatches(state) ? "Full local gate required" : "Local validation receipts:"] : ["Optional local validation receipts:"]),
    ...[...state.validationHistory ?? [], ...state.gated ? [state.gated] : []].flatMap(validation => [
      `- Fully validated: ${JSON.stringify(validation.candidate)}; tip ${validation.tip}`,
      ...(validation.carried ?? []).map(entry => `  - Carried: main ${entry.main}; tip ${entry.tip}; at ${entry.at}`),
    ]), ...testDecisionReport(state.testInventories?.flatMap(inventory => inventory.decisions) ?? state.gated?.decisions ?? [], state.attributionLog ?? []),
    ...hostedAttributionReport(state),
    ...laneRunReport(state),
    ...state.rows.flatMap(row => row.resolutionTests ? [
      "", `Resolution #${row.number}: ${row.resolutionTests.tip}; native main ${row.resolutionTests.main}; per-file comparison:`,
      ...row.resolutionTests.files.map(file => `- ${file}`),
      ...testDecisionReport([row.resolutionTests.decision], []),
      "", row.resolutionTests.confirmed.length ? "New resolution failures (publication withheld):" : "New resolution failures: none",
      ...row.resolutionTests.confirmed.map(entry =>
        `- ${entry.test.file} > ${entry.test.suite} > ${entry.test.name}; confirmations ${entry.confirmation.join(", ")}`.replace(/[\r\n]/g, " ")),
      ...(row.resolutionTests.decision.uncompared?.length ? ["", "Unresolved resolution failures (publication withheld):",
        ...row.resolutionTests.decision.uncompared.map(site =>
          `- ${site.file} > ${site.suite} > ${site.name}; native main did not establish a result or absence`.replace(/[\r\n]/g, " "))] : []),
    ] : []),
    "", "Adapted reviewed detectors:", ...(state.gated?.adapted ?? []).map(entry => `- ${entry.source}: ${entry.file}: ${entry.reason}`),
    "", "Skipped test files:", ...(state.gated?.notApplicable ?? []).map(entry => `- ${entry.source}: ${entry.file}: ${entry.reason}`), ...(state.batch ? ["", state.batch.url] : [])].join("\n");
}

function laneRunReport(state: RunState): string[] {
  const latest = state.laneRunCancellations?.at(-1);
  if (!latest) return [];
  return ["", `Lane runs cancelled at publication of ${latest.tip}:`, ...latest.lanes.map(lane => `- #${lane.number}@${lane.head}: `
    + (lane.unread ? "runs could not be read" : `${lane.cancelled.length} cancelled`
      + (lane.notCancelled.length ? `, ${lane.notCancelled.length} not cancelled (${lane.notCancelled.join(", ")})` : "")))];
}

function hostedAttributionReport(state: RunState): string[] {
  if (!state.hostedAttribution?.length) return [];
  return ["", "### Hosted check evidence", ...state.hostedAttribution.map(entry => entry.source === "privacy diagnostic"
    ? `- ${entry.check} at ${entry.tip}: privacy log diagnostic only; possible member paths ${entry.prs.map(number => `#${number}`).join(", ") || "none identified"}`
    : `- ${entry.check} at ${entry.tip}: red on unchanged reviewed head for ${entry.prs.map(number => `#${number}`).join(", ")}`)];
}

if (import.meta.main) {
  const [command, argument, ...flags] = process.argv.slice(2);
  if (command === "_bisect") {
    try { configuredGateLockDirectory(process.env.LLV_GATE_LOCK_DIR); }
    catch (error) { console.error((error as Error).message); process.exit(128); }
    try {
      const spec = JSON.parse(readFileSync(argument!, "utf8")) as { repo: string; stateFile: string; gate: Gate };
      const result = await new MergeBatch(spec.repo, spec.stateFile).bisectSubject(spec.gate);
      // A checker execution failure proves nothing about this commit. Abort
      // the bisect rather than translating it into a failing subject.
      if (gateCannotRun(spec.gate, result)) process.exit(128);
      process.exit(result.code === 0 ? 0 : result.code >= 127 ? 125 : 1);
    } catch (error) {
      if (error instanceof GateUnavailable) {
        // Git translates an aborted bisect to its own exit code. Keep the
        // interruption for the parent beside this invocation's command file.
        try { writeFileSync(`${argument}.interrupted`, error.message, { mode: 0o600, flag: "wx" }); }
        finally { process.exit(128); }
      }
      process.exit(125);
    }
  } else {
    const stateFile = join(process.env.TMPDIR ?? tmpdir(), "merge-batch.json");
    const lock = `${stateFile}.lock`;
    let held = false;
    let recording: Awaited<ReturnType<typeof openGateRecording>> | undefined;
    let output = "";
    try {
      // Register before claiming the batch lock so a competing invocation can
      // return its own refusal without waiting on or releasing the active run.
      // The driver already admits its heavy children individually.
      const launchRoot = process.env[GATE_CHECK_ROOT_ENV];
      if (launchRoot && (command === "gate" || command === "land")) {
        const log = join(launchRoot, `merge-${command}-${randomUUID()}.log`);
        recording = await openGateRecording(log, process.argv.slice(1));
        writeFileSync(join(recording.dir, "running"), "running\n", { flag: "wx", mode: 0o600 });
        process.stdout.write(`merge-batch: recording started\nrunId=${recording.runId}\n`);
      }
      mkdirSync(lock); held = true;
      const batch = new MergeBatch(process.cwd(), stateFile);
      if (command === "select" && !flags.length) {
        process.stdout.write(JSON.stringify(await batch.select(argument), null, 2) + "\n");
      } else if (command === "handoffs") {
        const routes = existsSync(stateFile) ? batch.read().handoffs : (JSON.parse(readFileSync(stateFile + ".selection", "utf8")) as Selection).integration;
        process.stdout.write(JSON.stringify(batch.verifyHandoffs(routes ?? [])) + "\n");
      } else {
        let state: RunState;
        if (command === "build" && argument) state = await batch.build(argument);
        else if (command === "gate" && argument === "--local" && (!flags.length || (flags.length === 1 && flags[0] === "--browser"))) {
          if (batch.read().selected) {
            const admission = await commandRunner(process.cwd(), [process.execPath, join(import.meta.dir, "cpu-admission.ts"), "--reuse-slot"]);
            if (admission.code) throw new Error("Run selected gate --local through delegatus-heavy");
          }
          state = await batch.gate({ browser: flags.includes("--browser") });
        } else if (command === "land") state = await batch.land();
        else if (command === "resolve" && /^[1-9]\d*$/.test(argument ?? "")) state = await batch.resolve(Number(argument));
        else throw new Error("Usage: merge-batch.ts select [N@sha,...] | handoffs | build --selected | build N@sha,... | gate --local [--browser] | land | resolve N");
        if (command === "gate" && state.selected && !state.gated && !state.landed) process.exitCode = 1;
        output = report(state) + "\n";
        process.stdout.write(output);
      }
    } catch (error) {
      output = failureReport(error, command ?? "the command");
      process.stderr.write(output);
      process.exitCode = error instanceof GateUnavailable ? TEMPORARY_GATE_FAILURE : 1;
    } finally {
      if (held) rmSync(lock, { recursive: true });
      if (recording) {
        try { writeFileSync(recording.fd, output); fsyncSync(recording.fd); }
        finally { closeSync(recording.fd); }
        publishGateExit(recording.dir, Number(process.exitCode ?? 0));
      }
    }
  }
}
