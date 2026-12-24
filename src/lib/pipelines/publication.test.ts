import { expect, test } from "bun:test";
import { keptHeadFiles, publicationApp403, publicationDeadlineKind, publicationDeadlineOnly, publicationFrozenInstallFailure, publicationTransportLine, pipelinePublishesRemoteBranch } from "./publication";
import { FORGE_PUSH_MINT_MARKER } from "../../../bin/forge-app-token.mjs";
import type { Pipeline } from "./types";
import { admissionLockWait } from "../../../scripts/cpu-admission-lock";
import { DEADLINE_RETRY_PUBLICATION_PUSH_MS, DEFAULT_PUBLICATION_PUSH_MS, PIPELINE_PUBLICATION_PUSH_MS, publicationPushBudgetMs } from "./gateBudget";

test("publication controller changes receive the extended push budget", () => {
  expect(publicationPushBudgetMs(["src/lib/pipelines/publication.ts"])).toBe(PIPELINE_PUBLICATION_PUSH_MS);
  expect(publicationPushBudgetMs(["src/lib/pipelines/publication.test.ts"])).toBe(PIPELINE_PUBLICATION_PUSH_MS);
  expect(publicationPushBudgetMs(["docs/change.md"])).toBe(DEFAULT_PUBLICATION_PUSH_MS);
});

test("the push budget grows with the selection a change makes, up to the deadline retry budget", () => {
  const sources = (count: number) => Array.from({ length: count }, (_, index) => `src/lib/area/module${index}.ts`);
  // Thirty selecting files keep the ordinary budget; prose never selects tests.
  expect(publicationPushBudgetMs(sources(30))).toBe(DEFAULT_PUBLICATION_PUSH_MS);
  expect(publicationPushBudgetMs([...sources(30), ...Array.from({ length: 40 }, (_, index) => `docs/note${index}.md`)])).toBe(DEFAULT_PUBLICATION_PUSH_MS);
  // Seventy add the comparator's ten minutes for forty more files, and the pack.
  expect(publicationPushBudgetMs(sources(70))).toBe(26 * 60_000);
  // A smaller selection never lowers a kind's own budget.
  expect(publicationPushBudgetMs([...sources(40), "src/lib/pipelines/engine.ts"])).toBe(PIPELINE_PUBLICATION_PUSH_MS);
  // However many files change, the first attempt stays within the retry budget.
  expect(publicationPushBudgetMs(sources(500))).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
  expect(publicationPushBudgetMs(sources(500), true)).toBe(DEADLINE_RETRY_PUBLICATION_PUSH_MS);
});

test("the publisher counts each green head file the hook kept once", () => {
  expect(keptHeadFiles("")).toBe(0);
  expect(keptHeadFiles(["touched-tests: kept green head file a.test.ts for a retry of this tree",
    "touched-tests: head file b.test.ts: 1ms wall; 0 failures; complete",
    "touched-tests: kept green head file b.test.ts for a retry of this tree",
    "touched-tests: kept green head file a.test.ts for a retry of this tree"].join("\n"))).toBe(2);
});

test.each(["remote: fatal error in commit_refs_rules", "! [remote rejected] HEAD -> lane (pre-receive hook declined)"])(
  "a remote ref refusal retains its diagnostic: %s", async line => {
    const outputTail = `pre-push: privacy\nPRIVACY GATE: PASS\npre-push: verified completed checks for this publication; transport admitted\n${line}\nerror: failed to push some refs`;
    const { publicationFailureCause } = await import("./git");
    expect(publicationTransportLine(outputTail)).toBe(line);
    expect(publicationFailureCause({ step: "publishing the pipeline branch", code: 1, signal: null, durationMs: 1, outputTail }))
      .toBe(`git push was refused (exit 1): ${line}`);
    expect(publicationApp403(outputTail)).toBe(false);
    expect(publicationDeadlineOnly(outputTail)).toBe(false);
    expect(publicationFrozenInstallFailure(outputTail)).toBe(false);
  });

async function admissionFailureOutput(): Promise<string> {
  let now = 0;
  const lines = ["pre-push: privacy", "pre-push: CPU admission for publication checks",
    "gate-slot: Waiting for the CPU queue · 8th · waited 7 min · high priority"];
  const wait = admissionLockWait(undefined, line => lines.push(line), {
    now: () => now, sleep: async ms => { now += ms; },
  });
  try { await wait(() => { throw Object.assign(new Error("queue busy"), { code: "SQLITE_BUSY" }); }); }
  catch (error) { lines.push(`gate-slot: ${(error as Error).message}`); }
  return lines.join("\n");
}

test("a bounded slot wait defers until admission and preserves an admitted refusal", () => {
  const output = ["pre-push: Cloud checks", "pre-push: Cloud unavailable after confirmation; running the same checks locally once",
    "pre-push: CPU admission for publication checks", "gate-slot: publication CPU admission expired before checks started",
    "admitted checks exited 76"].join("\n");
  expect(publicationDeadlineKind(output)).toBe("admission");
  for (const refusal of ["pre-push: types", "PRIVACY GATE: FAIL", "pre-push: touched tests: failed (1)",
    "pre-push: Cloud checks refused [test failure]: admitted checks exited 1",
    "pre-push: Cloud checks refused [timeout]: Cloud session deadline expired; remote cleanup unresolved",
    "owned runner: portable cleanup failed: worker remains", "owned test child guardian: surviving owned processes: 42"]) {
    expect(publicationDeadlineKind(output + "\n" + refusal)).toBeNull();
  }
});

test("privacy admission gets a retry unless a check issued a refusal", () => {
  const output = "pre-push: no verdict from privacy admission";
  expect(publicationDeadlineOnly(output)).toBe(true);
  expect(publicationDeadlineOnly(output + "\nPRIVACY GATE: FAIL")).toBe(false);
});

test("a production admission lock deadline before checks start is retryable", async () => {
  expect(publicationDeadlineOnly(await admissionFailureOutput())).toBe(true);
});

test("a Cloud execution deadline stays retryable unless its output includes a decisive refusal", () => {
  const timeout = "pre-push: Cloud checks refused [timeout]: Cloud check deadline expired; remote cleanup confirmed; no bound command receipt";
  expect(publicationDeadlineKind(timeout)).toBe("execution");
  expect(publicationDeadlineKind("pre-push: Cloud checks refused [timeout]: Cloud check deadline expired; remote cleanup unresolved")).toBeNull();
  expect(publicationDeadlineOnly(`${timeout}\n(fail) a.test.ts: named assertion`)).toBe(false);
  expect(publicationDeadlineOnly(`${timeout}\nowned runner: budget cleanup failed: child still running`)).toBe(false);
});

test("a clean owned test-file deadline is retryable execution evidence", () => {
  const output = "touched-tests: head: example.test.ts: runner deadline expired; comparison budget exhausted";
  expect(publicationDeadlineKind(output)).toBe("execution");
  expect(publicationDeadlineOnly(output)).toBe(true);
});

test("an admitted check exit 75 without terminal detail is a retryable deadline", () => {
  const output = ["pre-push: privacy", "PRIVACY GATE: PASS", "pre-push: CPU admission for publication checks",
    "pre-push: publication checks CPU wait: 83265 ms (excluded from execution budget)", "admitted checks exited 75"].join("\n");
  expect(publicationDeadlineKind(output)).toBe("execution");
  expect(publicationDeadlineOnly(output)).toBe(true);
  expect(publicationDeadlineOnly(`${output}\nNEW scripts/example.test.ts: assertion`)).toBe(false);
  expect(publicationDeadlineOnly(`${output}\nowned runner: budget cleanup failed: child remains`)).toBe(false);
});

test.each(["types", "eslint", "touched tests", "frozen install", "touched tests: failed (1)", "Linux tests: failed (1)"])("a started %s phase prevents an admission retry", async phase => {
  const output = await admissionFailureOutput();
  expect(publicationDeadlineOnly(`pre-push: ${phase}\n${output}`)).toBe(false);
  expect(publicationDeadlineOnly(`${output}\npre-push: ${phase}`)).toBe(false);
});

test.each(["PRIVACY GATE: FAIL", "NEW src/work.test.ts: named assertion",
  "owned runner: budget cleanup failed: child tree could not be stopped"])("a real refusal vetoes a pre-run admission retry: %s", async refusal => {
  expect(publicationDeadlineOnly(`${refusal}\n${await admissionFailureOutput()}`)).toBe(false);
});

test("queue waiting without a proven admission deadline keeps its refusal", () => {
  expect(publicationDeadlineOnly("pre-push: CPU admission for publication checks\ngate-slot: Waiting for the CPU queue · 8th · waited 7 min · high priority")).toBe(false);
});

test.each([
  "remote: Permission to acme/widgets.git denied to delivery[bot].",
  "fatal: unable to access repository: The requested URL returned error: 403",
  "fatal: HTTP 403",
])("App git denial after a verified fresh mint is transient: %s", output => {
  expect(publicationApp403(`${FORGE_PUSH_MINT_MARKER}\n${output}`)).toBe(true);
  expect(publicationApp403(output)).toBe(false);
});

test.each(["HTTP 401", "HTTP 404", "HTTP 500", "Permission denied (publickey)", "Everything up-to-date",
  "Delegatus refused this GitHub write: HTTP 403 while verifying the App installation"])("other failures keep their classification: %s", output => {
  expect(publicationApp403(`${FORGE_PUSH_MINT_MARKER}\n${output}`)).toBe(false);
});

test("a failed transport retains its error when git finishes with Everything up-to-date", async () => {
  const { publicationFailureCause } = await import("./git");
  expect(publicationFailureCause({ step: "publishing the pipeline branch", code: 1, signal: null, durationMs: 1700,
    outputTail: "error: RPC failed; HTTP 403 curl 22\nfatal: the remote end hung up unexpectedly\nEverything up-to-date" }))
    .toBe("git push was refused (exit 1): error: RPC failed; HTTP 403 curl 22");
});

test.each(["EEXIST: cannot create link", "pre-push: frozen install: failed (1)\nENOSPC"])("a frozen install refusal retains its environment cause: %s", refusal => {
  expect(publicationFrozenInstallFailure(`pre-push: frozen install\n${refusal}`)).toBe(true);
});

test.each([
  "(pass) a case: PRIVACY GATE: FAIL",
  "PRE-EXISTING src/work.test.ts: a case: PRIVACY GATE: FAIL",
  'expected: "PRIVACY GATE: FAIL"',
  "> PRIVACY GATE: FAIL",
  "(pass) a case: pre-push: privacy: failed (1)",
  '"pre-push: privacy: failed (1)"',
])("quoted privacy text preserves installer and deadline recovery: %s", line => {
  expect(publicationFrozenInstallFailure(`${line}\npre-push: frozen install\nEEXIST`)).toBe(true);
  expect(publicationDeadlineOnly(`${line}\nowned runner: deadline expired`)).toBe(true);
  expect(publicationApp403(`${FORGE_PUSH_MINT_MARKER}\n${line}\nfatal: HTTP 403`)).toBe(true);
});

test.each(["PRIVACY GATE: FAIL", "pre-push: privacy: failed (1)", "pre-push: privacy: refused"])("a privacy diagnostic remains decisive across recovery classifiers: %s", line => {
  expect(publicationFrozenInstallFailure(`${line}\npre-push: frozen install\nEEXIST`)).toBe(false);
  expect(publicationDeadlineOnly(`${line}\nowned runner: deadline expired`)).toBe(false);
  expect(publicationApp403(`${FORGE_PUSH_MINT_MARKER}\n${line}\nfatal: HTTP 403`)).toBe(false);
});

test.each([
  "(fail) named assertion [2.00ms]",
  "NEW src/work.test.ts: named assertion",
  "src/work.ts: error TS2353: invalid property",
  "pre-push: types: failed (1)",
  "owned runner: budget cleanup failed: child tree could not be stopped",
  "PRIVACY GATE: FAIL",
  "fatal: HTTP 403",
  "error: RPC failed; HTTP 403 curl 22",
  "remote: Permission denied",
])("a frozen install marker preserves a later decisive refusal: %s", refusal => {
  expect(publicationFrozenInstallFailure(`pre-push: frozen install\n${refusal}`)).toBe(false);
});

test("a frozen install marker preserves a verified App denial", () => {
  const output = `pre-push: frozen install\n${FORGE_PUSH_MINT_MARKER}\nfatal: HTTP 403`;
  expect(publicationApp403(output)).toBe(true);
  expect(publicationFrozenInstallFailure(output)).toBe(false);
});

test("a stale frozen install marker retains the Git transport cause", async () => {
  const { publicationFailureCause } = await import("./git");
  expect(publicationFailureCause({ step: "publishing the pipeline branch", code: 1, signal: null, durationMs: 1700,
    outputTail: "pre-push: frozen install\nfatal: HTTP 403" }))
    .toBe("git push was refused (exit 1): fatal: HTTP 403");
});

for (const [publication, disposition, remote, publishes] of [
  ["remote-branch", "owner", "", true],
  [undefined, "owner", "https://example.invalid/repo.git", true],
  [undefined, "owner", "", false],
  ["internal", "owner", "https://example.invalid/repo.git", false],
  [undefined, "comparison", "https://example.invalid/repo.git", false],
] as const) test(`publication ${publication ?? "implicit"}, ${disposition}, remote=${!!remote}`, () => {
  const delivery: NonNullable<Pipeline["delivery"]> = { target: { repository: "repo-fixture", branch: "refs/heads/lane", remote },
    disposition, publish: disposition === "owner" ? "enabled" : "disabled", active: disposition === "owner", ownerId: "lane", epoch: 1, journal: [] };
  expect(pipelinePublishesRemoteBranch({ publication, delivery })).toBe(publishes);
});


test.each([
  "pre-push: no verdict within the push budget of 840 s: \"touched tests\" was still running",
  "pre-push: touched tests: failed (124)\nowned runner: deadline expired",
  "NEW src/work.test.ts: <runner error> runner did not finish (124)",
  "command timed out after 900000ms",
  "pre-push: Viewer runtime: failed (124)\nowned runner: deadline expired",
  "pre-push: touched tests\ntouched-tests: no verdict: head: test run exceeded its 15 minute budget; 58 of 70 files completed; nothing was judged\npre-push: touched tests: failed (75)",
  "touched-tests: head: test run exceeded its 15 minute budget; gate error (blocking)",
  "touched-tests: baseline: test run exceeded its 15 minute budget; gate error (blocking)",
  "touched-tests: head rerun: test run exceeded its flaky rerun budget; gate error (blocking)",
  "touched-tests: base rerun: test run exceeded its flaky rerun budget; gate error (blocking)",
  "touched-tests: baseline: flaky rerun budget exhausted during setup; gate error (blocking)",
])("a deadline without a refusal is retryable: %s", output => {
  expect(publicationDeadlineOnly(output)).toBe(true);
});

test.each([
  "(fail) named assertion [2.00ms]",
  "NEW src/work.test.ts: named assertion",
  "NEW src/work.test.ts: <runner error> runner did not finish (124); (fail) named assertion",
  "pre-push: types: failed (1)",
  "pre-push: privacy: failed (1)",
  "PRIVACY GATE: FAIL",
  "owned runner: surviving owned processes: fixture",
  "owned runner: budget cleanup failed: child tree could not be stopped",
  "owned test child guardian: surviving owned processes: fixture",
  "owned test child guardian could not end an owned process",
  "owned runner guardian exceeded cleanup deadline",
  "stop them before pushing again",
])("a decisive refusal vetoes a capacity retry: %s", refusal => {
  expect(publicationDeadlineOnly(`pre-push: touched tests: failed (1)\n${refusal}\nowned runner: deadline expired`)).toBe(false);
});

test("an ordinary touched-test exit has no capacity evidence", () => {
  expect(publicationDeadlineOnly("pre-push: touched tests: failed (1)")).toBe(false);
});

test("paired ownership diagnostics preserve a later publication deadline", () => {
  const existing = "PRE-EXISTING src/work.test.ts: <ownership error> owned runner: surviving owned processes: head fixture (the base run of this file is broken the same way) (base: FAIL; head: FAIL; non-blocking note)";
  const base = "  Base diagnostic src/work.test.ts: <ownership error> owned runner: surviving owned processes: base fixture";
  const deadline = "owned runner: deadline expired";
  expect(publicationDeadlineKind([existing, base, deadline].join("\n"))).toBe("execution");
  expect(publicationDeadlineKind([existing, base, deadline, "NEW src/other.test.ts: <ownership error> owned runner: surviving owned processes: new fixture"].join("\n"))).toBeNull();
});

test.each([
  "NEW src/work.test.ts: named assertion", "PRIVACY GATE: FAIL", "pre-push: types: failed (1)",
  "owned runner: budget cleanup failed: child tree could not be stopped",
])("a comparator budget cannot erase a decisive refusal: %s", refusal => {
  for (const budget of ["touched-tests: no verdict: head: test run exceeded its 15 minute budget; nothing was judged",
    "touched-tests: head: test run exceeded its 15 minute budget; gate error (blocking)"]) {
    expect(publicationDeadlineOnly(`${budget}\n${refusal}`)).toBe(false);
    expect(publicationDeadlineOnly(`${refusal}\n${budget}`)).toBe(false);
  }
});

test.each([
  "touched-tests: baseline: dependency setup failed; gate error (blocking)",
  "touched-tests: head: test run exceeded its unknown budget; gate error (blocking)",
  "(pass) touched-tests: no verdict: quoted diagnostic",
])("a comparator fault keeps its refusal: %s", output => {
  expect(publicationDeadlineOnly(output)).toBe(false);
});

// The remote gate runner lost a started run (scripts/gate-runner/client.ts).
test("a gate runner without a verdict is retryable unless a refusal accompanies it", () => {
  const lost = "pre-push: CPU admission for publication checks\ngate-runner: no verdict: the connection to the runner was lost after 41 s; nothing was judged";
  expect(publicationDeadlineOnly(lost)).toBe(true);
  expect(publicationDeadlineOnly(`${lost}\nNEW src/work.test.ts: named assertion`)).toBe(false);
  expect(publicationDeadlineOnly(`PRIVACY GATE: FAIL\n${lost}`)).toBe(false);
  expect(publicationDeadlineOnly("gate-runner: running here: the runner is unavailable: ssh exited 255")).toBe(false);
});

test("a publication stopped by the gate runner names the runner", async () => {
  const { publicationFailureCause, publicationInterruptionCause } = await import("./git");
  const failure = { step: "publishing the pipeline branch", code: 75, signal: null, durationMs: 41_000,
    outputTail: "pre-push: CPU admission for publication checks\ngate-runner: no verdict: the connection to the runner was lost after 41 s; nothing was judged" };
  expect(publicationInterruptionCause(failure)).toBe("the gate runner returned no verdict for the hook's checks (the connection to the runner was lost after 41 s; nothing was judged), and the push did not reach the remote");
  expect(publicationFailureCause(failure)).toContain("the gate runner returned no verdict: the connection to the runner was lost after 41 s");
});
