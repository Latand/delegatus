import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ALWAYS_IN_SCOPE, executedPaths } from "./ci-platform-scope";
import { discover, plan } from "./gate-plan";
import { isolatedEnvironment } from "./local-gate";
import { comparatorEnding, touchedTests } from "./local-gate-tests";

const browserDrivers = [
  { file: "src/components/kanban/kanbanBoard.browser.test.tsx", flag: "LLV_KANBAN_BROWSER_TEST" },
  { file: "src/components/conversation/conversationWindow.browser.test.tsx", flag: "LLV_CONVERSATION_BROWSER_TEST" },
  { file: "src/components/mobile/issue1671Evidence.browser.test.tsx", flag: "LLV_SWIPE_BROWSER_TEST" },
];
const sharedBrowserInputs = new Set([...ALWAYS_IN_SCOPE, "test-preload.ts", "scripts/ci-test.ts"]);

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
  const local = plan("pre-push", changed, discover(root, base, changed));
  const filesFor = (name: string) => {
    const step = local.find(candidate => candidate.name === name);
    if (!step) return [];
    const [, , flag, ref, ...files] = step.command;
    if (flag !== "--base" || ref !== base || !files.length || files.some(file => !file.startsWith("./"))) {
      throw new Error(`Invalid file selection for ${name}`);
    }
    return files.map(file => file.slice(2)).sort();
  };
  const privacyTests = (existsSync(path.join(root, "scripts")) ? readdirSync(path.join(root, "scripts")) : [])
    .filter(file => /^privacy-.*\.test\.ts$/.test(file)).map(file => `scripts/${file}`);
  const privacyClosure = executedPaths(root, [...privacyTests, "test-preload.ts"]);
  const privacyWorkflowFiles = new Set([
    ".github/workflows/privacy-publication.yml",
    ".github/workflows/privacy-tracker-audit.yml",
  ]);
  const privacyRuns = changed.some(file => privacyClosure.has(file) || ALWAYS_IN_SCOPE.includes(file)
    || file.startsWith("scripts/privacy-") || file.startsWith("scripts/generate-privacy-")
    || file.startsWith("src/lib/privacy/") || privacyWorkflowFiles.has(file));
  // These suites already have exact-head required owners on every PR where
  // they apply. Avoid charging the scoped selection for the same coverage.
  const touched = omitRequiredOwnerTests(filesFor("touched tests"), privacyRuns);
  const browsers = browserDrivers.filter(({ file }) => {
    const owner = path.posix.dirname(file) + "/";
    const inputs = executedPaths(root, [file, "src/app/globals.css"]);
    return changed.some(changedFile => sharedBrowserInputs.has(changedFile) || inputs.has(changedFile)
      || changedFile.startsWith(owner) || changedFile.startsWith("public/"));
  });
  return { touched, linux: filesFor("Linux tests"), browsers };
}

async function owned(root: string, env: NodeJS.ProcessEnv, budget: number, ...args: string[]) {
  const command = Bun.spawn([process.execPath, path.join(import.meta.dir, "owned-runner.ts"),
    "--budget", String(budget), process.execPath, ...args], { cwd: root, env, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  const status = await command.exited;
  if (status !== 0) throw new Error(`${args.join(" ")} exited ${status}`);
}

async function runPullRequestTests(root: string, head: string, base: string) {
  const { touched, linux, browsers } = selectPullRequestTests(root, head, base);
  const summary = [
    "### Pull request test selection",
    "",
    `Head \`${head}\`, merge base \`${base}\``,
    "",
    "| Selection | Count |",
    "| --- | ---: |",
    `| Touched tests | ${touched.length} |`,
    `| Linux platform tests | ${linux.length} |`,
    `| Chrome drivers | ${browsers.length} |`,
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await Bun.write(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  for (const file of [...touched, ...linux, ...browsers.map(driver => driver.file)]) console.log(`PR test file ${JSON.stringify(file)}`);

  const scratch = mkdtempSync(path.join(tmpdir(), "pr-tests-"));
  try {
    const env = isolatedEnvironment(path.join(scratch, "env"), process.env);
    if (linux.length) await owned(root, env, 60_000, "scripts/verify-platform-backend.ts", "--expect", "linux");
    const files = [...touched, ...linux];
    if (files.length && (await touchedTests(root, base, files, { env, requireComplete: true })).introduced.length) return 1;
    if (browsers.length) {
      const chrome = Bun.which("google-chrome");
      if (!chrome) throw new Error("The selected browser drivers require Google Chrome");
      execFileSync(chrome, ["--version"], { env, stdio: "inherit" });
      for (const { file, flag } of browsers) {
        // The drivers can write evidence beside source files. Give each one a
        // checkout of its own so those writes cannot reach any other sample.
        const browser = mkdtempSync(path.join(tmpdir(), "pr-browser-"));
        try {
          const checkout = path.join(browser, "source");
          git(root, "clone", "--quiet", "--shared", "--no-checkout", "--", root, checkout);
          git(checkout, "checkout", "--quiet", "--detach", head);
          symlinkSync(path.join(root, "node_modules"), path.join(checkout, "node_modules"), "dir");
          const browserEnv = isolatedEnvironment(browser, env);
          const evidence = path.join(browser, "evidence");
          mkdirSync(evidence);
          Object.assign(browserEnv, {
            CHROME_BIN: chrome, [flag]: "1", LLV_TEST_STARTUP_HOME: browserEnv.HOME,
            LLV_EVIDENCE_DIR: evidence, LLV_CHROME_TMPDIR: browserEnv.TMPDIR,
          });
          await owned(checkout, browserEnv, 30 * 60_000, "scripts/ci-test.ts", file, "--", "--timeout=60000");
        } finally {
          rmSync(browser, { recursive: true, force: true });
        }
      }
    }
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const [head, base, ...extra] = process.argv.slice(2);
    if (!head || !base || extra.length) throw new Error("usage: ci-pr-tests.ts <head-sha> <merge-base-sha>");
    process.exitCode = await runPullRequestTests(path.resolve("."), head, base);
  } catch (error) {
    const ending = comparatorEnding(error);
    console.error(ending.line);
    process.exitCode = ending.code;
  }
}
