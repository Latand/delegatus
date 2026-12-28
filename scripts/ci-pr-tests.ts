import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { nestedComparisonFile, nestedReservation, TEST_RUNNER_CAP_ENV, testRunnerCap } from "./gate-test-slots";
import { discover, plan } from "./gate-plan";

export const browserDrivers = [
  { file: "src/components/kanban/kanbanBoard.browser.test.tsx", flag: "LLV_KANBAN_BROWSER_TEST" },
  { file: "src/components/conversation/conversationWindow.browser.test.tsx", flag: "LLV_CONVERSATION_BROWSER_TEST" },
  { file: "src/components/mobile/issue1671Evidence.browser.test.tsx", flag: "LLV_SWIPE_BROWSER_TEST" },
];

/** Chrome's SingletonSocket path must fit `sun_path` (107 bytes on Linux).
 * Under this root the test preload, the gate sandbox and Chrome's own profile
 * directory nest `/llv-test-run-XXXXXX/delegatus-local-gate-XXXXXX/
 * com.google.Chrome.XXXXXX/SingletonSocket`, 89 bytes. */
export const CHROME_SOCKET_SUFFIX_BYTES = 89;
export const UNIX_SOCKET_PATH_BYTES = 107;

/** A private TMPDIR directly under the OS temp root, outside the driver's
 * isolated environment tree, short enough for Chrome's singleton socket. */
export function shortBrowserTemp(parent = tmpdir()): string {
  const root = mkdtempSync(path.join(parent, "prc-"));
  if (Buffer.byteLength(root) + CHROME_SOCKET_SUFFIX_BYTES > UNIX_SOCKET_PATH_BYTES) {
    rmSync(root, { recursive: true, force: true });
    throw new Error(`Browser temp root ${root} leaves no room for Chrome's singleton socket`);
  }
  return root;
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

export function omitRequiredOwnerTests(files: readonly string[], privacyRuns: boolean) {
  return files.filter(file => file !== "scripts/bun-runtime-workflow.test.ts"
    && !(privacyRuns && /^scripts\/privacy-.*\.test\.ts$/.test(file)));
}

export function selectPullRequestTests(root: string, head: string, base: string) {
  for (const sha of [head, base]) {
    if (!/^[0-9a-f]{40}$/.test(sha) || git(root, "rev-parse", "--verify", `${sha}^{commit}`).trim() !== sha) {
      throw new Error("PR tests require the event head and its resolved merge base");
    }
  }
  if (git(root, "rev-parse", "HEAD").trim() !== head || git(root, "status", "--porcelain", "--untracked-files=all")) {
    throw new Error("PR test checkout must be clean at the event head");
  }
  // Both trees are fetched by SHA. The hosted checkout can be shallow because
  // GitHub resolved their merge base against the base SHA from this event.
  const changed = git(root, "diff", "--no-renames", "--name-only", "-z", base, head, "--").split("\0").filter(Boolean);
  const scope = discover(root, base, changed);
  const local = plan("pre-push", changed, scope);
  const filesFor = (name: string) => {
    const step = local.find(candidate => candidate.name === name);
    if (!step) return [];
    const [, , flag, ref, ...files] = step.command;
    if (flag !== "--base" || ref !== base || !files.length || files.some(file => !file.startsWith("./"))) {
      throw new Error(`Invalid file selection for ${name}`);
    }
    return files.map(file => file.slice(2)).sort();
  };
  // These suites already have exact-head required owners on every PR where
  // they apply. Avoid charging the scoped selection for the same coverage.
  const touched = omitRequiredOwnerTests(filesFor("touched tests"), !!scope.privacySelfTests?.length);
  return { touched, linux: filesFor("Linux tests") };
}

const enginePrefix = "src/lib/pipelines/engine.";
const isEngine = (file: string) => file.startsWith(enginePrefix);
const maxShards = 26;

// Slowest complete head sample per file in #5629 and #5630, rounded up
// to seconds. Engine keys omit the common prefix and .test.ts suffix.
// Ordinary files at or below 20 seconds use the same floor as unseen ones.
const engineSeconds: Record<string, number> = {
  "accountGuard": 200, "accounting": 25, "activation": 78, "attemptGitCustody": 60, "capacity": 50,
  "claudeAccountStays": 9, "claudeCloud": 74, "claudeCloud.wait": 46, "claudeLimit": 21, "closeAttempts": 13,
  "cloud.collect.part2": 48, "cloud.collect.part3": 111, "cloud.collect": 78, "cloud.continuation": 270,
  "cloud.deadline": 146, "cloud.lifecycle": 165, "cloud.taskStart": 71, "cloud": 132, "cloud.wait": 41,
  "configuredRetry": 38, "containment": 119, "controllerPass.coldProvisioning": 56,
  "controllerPass.restartStop": 11, "controllerPass.restartWithdrawal": 16,
  "controllerPass.restartWithdrawalSettlement": 30, "controllerPass": 176, "controllerSnapshot": 11,
  "cpuAdmissionPolling": 93, "cpuQueue": 7, "cpuStageRepoll": 4, "creation": 76, "deliveryConfirmation": 10,
  "dependencies": 8, "fencedMessage": 50, "historyWrites": 13, "hostExit": 59, "inactiveAccount": 5,
  "issueDelivery": 4, "launchLease": 52, "mechanicalRecovery.authority": 90, "mechanicalRecovery.launch": 41,
  "mechanicalRecovery": 73, "missingWorktree": 70, "pause": 8, "pauseMetadata": 8, "ports.part2": 126,
  "ports.part3": 189, "ports": 155, "privacyCorrelation": 4, "proactive.part2": 186, "proactive.pending": 45,
  "proactive": 229, "proactive.workerCapacity": 90, "projectAliases": 5, "providerBudget": 63,
  "providerBudgetChains.part2": 230, "providerBudgetChains.part3": 207, "providerBudgetChains": 226,
  "providerBudgetKinds": 70, "providerBudgetOutput.part2": 25, "providerBudgetOutput.part3": 33,
  "providerBudgetOutput": 25, "providerBudgetPoolOutput.part2": 25, "providerBudgetPoolOutput.part3": 30,
  "providerBudgetPoolOutput": 26, "providerChains.part2": 79, "providerChains": 170,
  "providerReset.part2": 192, "providerReset.part3": 113, "providerReset": 84, "providerSignals": 166,
  "provisioning": 74, "publication": 121, "publicationLanguage": 3, "recoveredPending": 48,
  "recovery.part2": 166, "recovery": 53, "recoveryAdmission.part2": 90, "recoveryAdmission": 84,
  "recoveryAuthority.part2": 137, "recoveryAuthority": 174, "refreshCompletion": 12, "restartStages": 58,
  "restoreContinuation": 167, "roleMemoryDispatch.custody": 85, "roleMemoryDispatch.recovery": 82,
  "roleMemoryDispatch": 77, "rolePrivacy": 46, "rolePrivacyEffects.part2": 123,
  "rolePrivacyEffects.part3": 125, "rolePrivacyEffects": 131, "routing": 118, "settlement.lifecycle": 52,
  "settlement.publicationRetry": 47, "settlement.review": 103, "settlement": 111, "settlementAuthority": 10,
  "settlementPreparation": 82, "setupRecipe": 126, "snapshotRetry": 25, "spawnRetry": 104, "spawnSilence": 25,
  "succession.capacity": 10, "succession.part2": 96, "succession.part3": 146, "succession.part4": 27,
  "succession.quotaRecovery": 68, "succession": 23, "suspendedRetry": 34, "terminalFixPublication": 17,
  "watchdogRegression": 12, "workspaceRequirements": 14,
};
const otherSeconds: Record<string, number> = {
  "scripts/owned-runner.portable.test.ts": 31,
  "src/lib/accounts/migration/coordinator.budget.test.ts": 47,
  "src/lib/accounts/migration/coordinator.test.ts": 23,
  "src/lib/agent/registry.deliveryRead.test.ts": 25,
  "src/lib/agent/registry.migrationStop.archivedHistory.test.ts": 95,
  "src/lib/agent/registry.migrationStop.hotHistory.test.ts": 72,
  "src/lib/agent/registry.migrationStop.orderingClocks.test.ts": 72,
  "src/lib/agent/registry.migrationStop.orderings.test.ts": 92,
  "src/lib/agent/registry.migrationStop.orderingsRemainder.test.ts": 77,
  "src/lib/agent/registry.migrationStop.scope.test.ts": 29,
  "src/lib/agent/registry.migrationStop.test.ts": 64,
  "src/lib/agent/registry.servingWriters.test.ts": 26,
  "src/lib/agent/registry.sqlite.test.ts": 99,
  "src/lib/agent/registry.test.ts": 24,
  "src/lib/agent/registry.writerWait.test.ts": 22,
  "src/lib/agent/spawnCommand.contention.test.ts": 49,
  "src/lib/agent/spawnCommand.registryLock.test.ts": 50,
  "src/lib/agent/spawnCommand.telegram.test.ts": 47,
  "src/lib/mcp/callCost.test.ts": 22,
  "src/lib/mcp/stdio.admissionRecovery.integration.test.ts": 177,
  "src/lib/mcp/stdio.integration.test.ts": 46,
  "src/lib/mcp/stdio.nativeCaller.integration.test.ts": 143,
  "src/lib/mcp/stdio.proxyRecovery.integration.test.ts": 231,
  "src/lib/mcp/stdio.recovery.integration.test.ts": 123,
  "src/lib/pipelines/parkedPublication.test.ts": 102,
  "src/lib/pipelines/publicationProducerRepair.test.ts": 70,
  // These two outlast the 300 second file limit on hosted runners and need its
  // longer retry. One shard has room for one such retry.
  "src/lib/pipelines/publicationRepairHandoff.test.ts": 465,
  "src/lib/pipelines/runtimeSwitch.test.ts": 300,
  "src/lib/pipelines/stageAttemptPush.attemptAncestry.test.ts": 79,
  "src/lib/pipelines/stageAttemptPush.mainAncestry.test.ts": 25,
  "src/lib/runtime/structuredMessageDelivery.test.ts": 29,
  "src/lib/runtime/structuredSpawn.integration.test.ts": 44,
};

function fileSeconds(file: string) {
  if (isEngine(file)) {
    const key = file.slice(enginePrefix.length).replace(/\.test\.ts$/, "");
    return Object.hasOwn(engineSeconds, key) ? engineSeconds[key]! : 180;
  }
  return otherSeconds[file] ?? (nestedComparisonFile(file) ? 120 : 20);
}

/** Replay the comparator's path order and FIFO slot reservations. At either
 * hosted cap only one worker can claim a nested file at a time. While it
 * waits or runs, other workers can already queue ordinary files behind it. */
function headSeconds(files: readonly string[]) {
  const cap = shardRunnerCap(files, "4");
  const workers = Array<number>(cap).fill(0);
  const slots = Array<number>(cap).fill(0);
  const ordinary: string[] = [], nested: string[] = [];
  for (const file of [...files].sort()) (nestedComparisonFile(file) ? nested : ordinary).push(file);
  let i = 0, j = 0, nestedUntil = 0, start = 0;
  while (i < ordinary.length || j < nested.length) {
    const ready = workers[0]!;
    const useNested = i === ordinary.length
      || (j < nested.length && nestedUntil <= ready && nested[j]! < ordinary[i]!);
    const file = useNested ? nested[j++]! : ordinary[i++]!;
    const width = useNested ? nestedReservation(cap) : 1;
    // Reservations start in request order, once all requested slots are free.
    start = Math.max(start, ready, slots[width - 1]!, useNested ? nestedUntil : 0);
    const end = start + fileSeconds(file);
    if (useNested) nestedUntil = end;
    workers[0] = end;
    workers.sort((a, b) => a - b);
    slots.fill(end, 0, width).sort((a, b) => a - b);
  }
  return workers[cap - 1]!;
}

/** Balance by weight first, then allow for idle slots in execution order. */
export function packShards(files: readonly string[], count: number) {
  if (!Number.isInteger(count) || count < 1 || count > maxShards) throw new Error(`Invalid shard count ${count}`);
  const cap = shardRunnerCap(files, "4");
  const shards = Array.from({ length: count }, () => ({ weight: 0, files: [] as string[] }));
  const ordered = [...new Set(files)].sort().map(file => ({
    file, nested: nestedComparisonFile(file), seconds: fileSeconds(file),
  })).sort((a, b) => Number(b.nested) - Number(a.nested) || b.seconds - a.seconds);
  for (const { file, nested, seconds } of ordered) {
    const target = shards.reduce((best, shard) => shard.weight < best.weight ? shard : best);
    const previous = target.files.at(-1);
    target.weight += nested || !previous || nestedComparisonFile(previous) ? seconds : seconds / cap;
    target.files.push(file);
  }
  return shards.map(({ files, weight }) => ({ files, seconds: Math.max(weight, headSeconds(files)) }));
}

export function planShards(files: readonly string[], changedFiles: number) {
  const minimum = changedFiles > 150 ? maxShards : Math.min(6, Math.max(1, new Set(files).size));
  for (let count = minimum; ; count++) {
    const shards = packShards(files, count);
    // Leave 40% of even the shortest (15 minute) head phase in reserve.
    if (count === maxShards || shards.every(shard => shard.seconds <= 540)) return shards;
  }
}

async function writePlan(root: string, head: string, base: string, changedFiles: number) {
  const { touched, linux } = selectPullRequestTests(root, head, base);
  const shards = planShards([...touched, ...linux], changedFiles);
  await summarize([
    `### Pull request test plan, ${shards.length} shards`,
    "",
    "| Shard | Files | Estimated head seconds |",
    "| ---: | ---: | ---: |",
    ...shards.map(({ files, seconds }, i) => `| ${i + 1} | ${files.length} | ${Math.ceil(seconds)} |`),
  ]);
  const ids = shards.map((_, i) => i + 1);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `shards=${JSON.stringify(ids)}\n`);
}

async function owned(root: string, env: NodeJS.ProcessEnv, budget: number, ...args: string[]) {
  const command = Bun.spawn([process.execPath, path.join(import.meta.dir, "owned-runner.ts"),
    "--budget", String(budget), process.execPath, ...args], { cwd: root, env, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  const status = await command.exited;
  if (status !== 0) throw new Error(`${args.join(" ")} exited ${status}`);
}

async function summarize(lines: string[]) {
  const summary = lines.join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await Bun.write(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
}

// Engine restart tests run another Bun interpreter under its own supervisor
// and guardian. Leave room for those children on the hosted four-slot runner.
export function shardRunnerCap(files: readonly string[], configured: string | undefined): number {
  const cap = testRunnerCap(configured);
  return files.some(isEngine) ? Math.min(cap, 2) : cap;
}

async function runPullRequestTests(root: string, head: string, base: string, shard: { index: number; count: number }) {
  const { touched, linux } = selectPullRequestTests(root, head, base);
  const { isolatedEnvironment } = await import("./local-gate");
  const { touchedTests } = await import("./local-gate-tests");
  const mine = new Set(packShards([...touched, ...linux], shard.count)[shard.index]!.files);
  const shardTouched = touched.filter(file => mine.has(file));
  const shardLinux = linux.filter(file => mine.has(file) && !shardTouched.includes(file));
  await summarize([
    `### Pull request test selection, shard ${shard.index + 1} of ${shard.count}`,
    "",
    `Head \`${head}\`, merge base \`${base}\``,
    "",
    "| Selection | All shards | This shard |",
    "| --- | ---: | ---: |",
    `| Touched tests | ${touched.length} | ${shardTouched.length} |`,
    `| Linux platform tests | ${linux.length} | ${shardLinux.length} |`,
  ]);
  for (const file of [...shardTouched, ...shardLinux]) console.log(`PR test file ${JSON.stringify(file)}`);

  const scratch = mkdtempSync(path.join(tmpdir(), "pr-tests-"));
  try {
    const env = isolatedEnvironment(path.join(scratch, "env"), process.env);
    // The backend check is one per selection, owned by the first shard.
    if (linux.length && shard.index === 0) await owned(root, env, 60_000, "scripts/verify-platform-backend.ts", "--expect", "linux");
    const files = [...shardTouched, ...shardLinux];
    env[TEST_RUNNER_CAP_ENV] = String(shardRunnerCap(files, env[TEST_RUNNER_CAP_ENV]));
    if (files.length && (await touchedTests(root, base, files, { env, requireComplete: true })).introduced.length) return 1;
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** One named driver at `head`, for a dispatched run. `base` is the revision
 * its paired cases compare against; `tests` optionally narrows it by name. */
export function browserDriverEnvironment(driver: (typeof browserDrivers)[number], base: string, chrome: string,
  isolated: NodeJS.ProcessEnv, temp: string, evidence: string): NodeJS.ProcessEnv {
  return {
    ...isolated, CHROME_BIN: chrome, [driver.flag]: "1", LLV_TEST_STARTUP_HOME: isolated.HOME,
    LLV_EVIDENCE_DIR: evidence, TMPDIR: temp, CLAUDE_CODE_TMPDIR: temp, LLV_CHROME_TMPDIR: temp,
    // The conversation driver reads its parser baseline from this revision.
    LLV_HISTORY_BASE: base,
    // Paired composer timings need a prebuilt base bundle that only a local
    // measurement supplies; a hosted run checks the isolation smoke cell.
    ISOLATION_MODE: isolated.ISOLATION_MODE ?? "smoke",
  };
}

async function runBrowserDriver(root: string, head: string, base: string, file: string, tests: string | undefined, budgetMinutes: number) {
  const { isolatedEnvironment } = await import("./local-gate");
  const driver = browserDrivers.find(candidate => candidate.file === file);
  if (!driver) throw new Error(`Unknown browser driver ${file}`);
  for (const sha of [head, base]) {
    if (!/^[0-9a-f]{40}$/.test(sha) || git(root, "rev-parse", "--verify", `${sha}^{commit}`).trim() !== sha) {
      throw new Error("Browser drivers require the head and its resolved base");
    }
  }
  if (git(root, "rev-parse", "HEAD").trim() !== head) throw new Error("Browser driver checkout must be at the head");
  await summarize([`### Browser driver \`${file}\``, "", `Head \`${head}\`, base \`${base}\`${tests ? `, tests matching \`${tests}\`` : ""}`]);
  const chrome = Bun.which("google-chrome");
  if (!chrome) throw new Error("The browser driver requires Google Chrome");
  const browser = mkdtempSync(path.join(tmpdir(), "pr-browser-"));
  // Chrome's singleton socket lives under TMPDIR, so the driver's temp root
  // stays short and apart from the isolated tree that holds its home and state.
  const temp = shortBrowserTemp();
  try {
    const evidence = path.join(browser, "evidence");
    mkdirSync(evidence);
    const env = browserDriverEnvironment(driver, base, chrome, isolatedEnvironment(browser, process.env), temp, evidence);
    execFileSync(chrome, ["--version"], { env, stdio: "inherit" });
    await owned(root, env, budgetMinutes * 60_000, "scripts/ci-test.ts", file, "--", "--timeout=60000", ...(tests ? ["-t", tests] : []));
    return 0;
  } finally {
    rmSync(temp, { recursive: true, force: true });
    rmSync(browser, { recursive: true, force: true });
  }
}

type PullRequestTestRequest = { head: string; base: string } & (
  { changedFiles: number } | { browser: string; tests?: string; budgetMinutes: number } | { shard: { index: number; count: number } });

export function parseArguments(args: readonly string[]): PullRequestTestRequest {
  const [head, base, mode, value, ...extra] = args;
  const usage = "usage: ci-pr-tests.ts <head-sha> <base-sha> [--plan <changed-files> | --shard <k>/<n> | --browser <driver> [--budget-minutes <m>] [--tests <pattern>]]";
  if (!head || !base || (mode !== undefined && value === undefined)) throw new Error(usage);
  if (mode === undefined) return { head, base, shard: { index: 0, count: 1 } };
  if (mode === "--plan" && !extra.length && /^(0|[1-9]\d*)$/.test(value!)) return { head, base, changedFiles: Number(value) };
  if (mode === "--browser") {
    let budgetMinutes = 55, tests: string | undefined;
    for (let at = 0; at < extra.length; at += 2) {
      const [option, setting] = [extra[at], extra[at + 1]];
      if (option === "--tests" && setting && tests === undefined) tests = setting;
      else if (option === "--budget-minutes" && setting && /^[1-9]\d*$/.test(setting)) budgetMinutes = Number(setting);
      else throw new Error(usage);
    }
    return { head, base, browser: value!, budgetMinutes, ...(tests ? { tests } : {}) };
  }
  const match = mode === "--shard" ? /^([1-9]\d*)\/([1-9]\d*)$/.exec(value!) : null;
  if (extra.length || !match || Number(match[1]) > Number(match[2]) || Number(match[2]) > maxShards) throw new Error(usage);
  return { head, base, shard: { index: Number(match[1]) - 1, count: Number(match[2]) } };
}

if (import.meta.main) {
  const request = parseArguments(process.argv.slice(2));
  const root = path.resolve(".");
  if ("changedFiles" in request) {
    await writePlan(root, request.head, request.base, request.changedFiles);
  } else {
    try {
      process.exitCode = "browser" in request
        ? await runBrowserDriver(root, request.head, request.base, request.browser, request.tests, request.budgetMinutes)
        : await runPullRequestTests(root, request.head, request.base, request.shard);
    } catch (error) {
      const { comparatorEnding } = await import("./local-gate-tests");
      const ending = comparatorEnding(error);
      console.error(ending.line);
      process.exitCode = ending.code;
    }
  }
}
