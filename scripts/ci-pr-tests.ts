import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ALWAYS_IN_SCOPE, executedPaths } from "./ci-platform-scope";
import { discover, plan } from "./gate-plan";
import { isolatedEnvironment } from "./local-gate";
import { comparatorEnding, nestedComparisonFile, touchedTests } from "./local-gate-tests";

export const browserDrivers = [
  { file: "src/components/kanban/kanbanBoard.browser.test.tsx", flag: "LLV_KANBAN_BROWSER_TEST" },
  { file: "src/components/conversation/conversationWindow.browser.test.tsx", flag: "LLV_CONVERSATION_BROWSER_TEST" },
  { file: "src/components/mobile/issue1671Evidence.browser.test.tsx", flag: "LLV_SWIPE_BROWSER_TEST" },
];
// A change to how the drivers are installed or run exercises every driver.
const sharedBrowserInputs = new Set([...ALWAYS_IN_SCOPE, "test-preload.ts", "scripts/ci-test.ts",
  "scripts/ci-pr-tests.ts", ".github/workflows/bun-runtime.yml"]);

/** Files that change what a browser draws. The drivers' import closure covers
 * most of `src/lib`; logic there has its own unit tests, so a server, script
 * or library change alone does not start a browser. */
export function rendersInBrowser(file: string): boolean {
  if (file.startsWith("src/app/api/")) return false;
  return /^src\/(?:components|hooks|styles|app|lib\/i18n)\//.test(file) || file.endsWith(".css") || file.startsWith("public/");
}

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
  const drawn = changed.filter(rendersInBrowser);
  const browsers = browserDrivers.filter(({ file }) => {
    const owner = path.posix.dirname(file) + "/";
    if (changed.some(changedFile => sharedBrowserInputs.has(changedFile) || changedFile.startsWith(owner))) return true;
    if (!drawn.length) return false;
    const inputs = executedPaths(root, [file, "src/app/globals.css"]);
    return drawn.some(changedFile => inputs.has(changedFile) || changedFile.startsWith("public/"));
  });
  return { touched, linux: filesFor("Linux tests"), browsers };
}

/** Deterministic longest-first packing. Comparator fixtures run one at a time
 * on a hosted runner, so they are spread across shards before ordinary files;
 * file size stands in for duration within each class. */
export function shardFiles(files: readonly string[], index: number, count: number, size: (file: string) => number): string[] {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error(`Invalid shard ${index + 1}/${count}`);
  }
  const unique = [...new Set(files)].sort();
  const weights = new Map(unique.map(file => [file, size(file)]));
  const order = (group: string[]) => group.sort((a, b) => weights.get(b)! - weights.get(a)! || (a < b ? -1 : 1));
  const shards = Array.from({ length: count }, () => ({ nested: 0, ordinary: 0, files: [] as string[] }));
  const pack = (group: string[], key: "nested" | "ordinary") => {
    for (const file of order(group)) {
      // Ties go to the lowest shard index, so every job derives the same plan.
      const target = shards.reduce((best, shard) => shard[key] < best[key] ? shard : best);
      target[key] += weights.get(file)!;
      target.files.push(file);
    }
  };
  pack(unique.filter(nestedComparisonFile), "nested");
  pack(unique.filter(file => !nestedComparisonFile(file)), "ordinary");
  return shards[index]!.files.sort();
}

const fileSize = (root: string) => (file: string) => statSync(path.join(root, file), { throwIfNoEntry: false })?.size ?? 0;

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

async function runPullRequestTests(root: string, head: string, base: string, shard: { index: number; count: number }) {
  const { touched, linux } = selectPullRequestTests(root, head, base);
  const size = fileSize(root);
  const mine = new Set(shardFiles([...touched, ...linux], shard.index, shard.count, size));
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
    if (files.length && (await touchedTests(root, base, files, { env, requireComplete: true })).introduced.length) return 1;
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function runBrowserDriver(root: string, head: string, base: string, file: string) {
  const driver = browserDrivers.find(candidate => candidate.file === file);
  if (!driver) throw new Error(`Unknown browser driver ${file}`);
  const selected = selectPullRequestTests(root, head, base).browsers.includes(driver);
  await summarize([`### Browser driver \`${file}\``, "", selected ? "Selected by this change." : "Not selected: no change reaches what it draws."]);
  if (!selected) return 0;
  const chrome = Bun.which("google-chrome");
  if (!chrome) throw new Error("The selected browser driver requires Google Chrome");
  const browser = mkdtempSync(path.join(tmpdir(), "pr-browser-"));
  // Chrome's singleton socket lives under TMPDIR, so the driver's temp root
  // stays short and apart from the isolated tree that holds its home and state.
  const temp = shortBrowserTemp();
  try {
    const browserEnv = isolatedEnvironment(browser, process.env);
    const evidence = path.join(browser, "evidence");
    mkdirSync(evidence);
    Object.assign(browserEnv, {
      CHROME_BIN: chrome, [driver.flag]: "1", LLV_TEST_STARTUP_HOME: browserEnv.HOME,
      LLV_EVIDENCE_DIR: evidence, TMPDIR: temp, CLAUDE_CODE_TMPDIR: temp, LLV_CHROME_TMPDIR: temp,
    });
    execFileSync(chrome, ["--version"], { env: browserEnv, stdio: "inherit" });
    await owned(root, browserEnv, 55 * 60_000, "scripts/ci-test.ts", file, "--", "--timeout=60000");
    return 0;
  } finally {
    rmSync(temp, { recursive: true, force: true });
    rmSync(browser, { recursive: true, force: true });
  }
}

type PullRequestTestRequest = { head: string; base: string } & (
  { browser: string } | { shard: { index: number; count: number } });

export function parseArguments(args: readonly string[]): PullRequestTestRequest {
  const [head, base, mode, value, ...extra] = args;
  const usage = "usage: ci-pr-tests.ts <head-sha> <merge-base-sha> [--shard <k>/<n> | --browser <driver>]";
  if (!head || !base || extra.length || (mode !== undefined && value === undefined)) throw new Error(usage);
  if (mode === undefined) return { head, base, shard: { index: 0, count: 1 } };
  if (mode === "--browser") return { head, base, browser: value! };
  const match = mode === "--shard" ? /^([1-9]\d*)\/([1-9]\d*)$/.exec(value!) : null;
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(usage);
  return { head, base, shard: { index: Number(match[1]) - 1, count: Number(match[2]) } };
}

if (import.meta.main) {
  try {
    const request = parseArguments(process.argv.slice(2));
    const root = path.resolve(".");
    process.exitCode = "browser" in request
      ? await runBrowserDriver(root, request.head, request.base, request.browser)
      : await runPullRequestTests(root, request.head, request.base, request.shard);
  } catch (error) {
    const ending = comparatorEnding(error);
    console.error(ending.line);
    process.exitCode = ending.code;
  }
}
