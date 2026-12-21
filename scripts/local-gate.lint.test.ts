import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHookFixture } from "./local-gate.fixture";

const root = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function hookFixture(realLint = false, controlledClock = false) {
  return createHookFixture(root, roots, realLint, controlledClock);
}
// Pending merges and their published baseline: local-gate.lint.merge.test.ts.
for (const mode of ["pre-commit", "pre-push"] as const) test(`${mode} allows KanbanBoard baseline errors and rejects one added error by file/line`, () => {
  const f = hookFixture(true);
  const file = "src/components/kanban/KanbanBoard.tsx";
  mkdirSync(path.dirname(path.join(f.dir, file)), { recursive: true });
  const source = readFileSync(path.join(root, file), "utf8");
  writeFileSync(path.join(f.dir, file), source);
  f.git("add", file);
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-m", "Kanban baseline"], { cwd: f.dir, env: f.env });
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(path.join(f.dir, file), `// Harmless line shift\n${source}`);
  f.git("add", file);
  const run = () => spawnSync("bash", [`.githooks/${mode}`], { cwd: f.dir, env: f.env, encoding: "utf8" });
  const accepted = run();
  expect(accepted.status).toBe(0);
  expect((accepted.stdout + accepted.stderr)).toContain("0 errors introduced by this change");
  expect((accepted.stdout + accepted.stderr)).toMatch(/[1-9]\d* errors already on the base in files with head errors \(not blocking\)/);
  writeFileSync(path.join(f.dir, file), `// Harmless line shift\n${source}\nexport const addedLintError: any = 1;\n`);
  f.git("add", file);
  const refused = run();
  expect(refused.status).not.toBe(0);
  expect((refused.stdout + refused.stderr)).toContain("1 errors introduced by this change");
  expect(refused.stderr).toMatch(/src\/components\/kanban\/KanbanBoard\.tsx:\d+:\d+ @typescript-eslint\/no-explicit-any/);
  writeFileSync(path.join(f.dir, file), `// Harmless line shift\n${source}`);
  f.git("add", file);
}, 120000);

// remote-gate-runner.md §8.16: with dg-run configured the commit hook sends
// its lint to the test machine through the pre-push route and never lints
// here; without a remote verdict the commit is not made.
test("pre-commit eslint takes the test machine route when dg-run is configured and never runs here", () => {
  const f = hookFixture();
  const dgRunLog = path.join(f.tempRoot, "dg-run.log"), config = path.join(f.tempRoot, "gate-runner.json");
  writeFileSync(path.join(f.dir, "shims", "dg-run"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(dgRunLog)}\necho "dg-run: connection refused" >&2\nexit 125\n`, { mode: 0o755 });
  writeFileSync(path.join(f.dir, "example.ts"), "export const value = 2;\n");
  f.git("add", "example.ts");
  // A test run, and an explicit LLV_GATE_RUNNER=off, never route; this one
  // stands for an agent's commit.
  const env: Record<string, string | undefined> = { ...f.env, LLV_GATE_RUNNER_CONFIG: config, LLV_GATE_RUNNER_CACHE: path.join(f.tempRoot, "runner-cache"), TMPDIR: f.tempRoot };
  delete env.NODE_ENV;
  delete env.LLV_GATE_RUNNER;
  const run = () => spawnSync("bash", [".githooks/pre-commit"], { cwd: f.dir, env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 110_000 });
  const linted = () => f.calls().filter(call => call.args[0] === "scripts/eslint-changes.ts").length;
  writeFileSync(config, JSON.stringify({ ssh: "runner-alias", dgRun: { project: "fixture-gate" } }));
  const routed = run();
  const output = routed.stdout + routed.stderr;
  expect(output).toContain("pre-commit: eslint: runs on the test machine through dg-run (no local fallback)");
  // Nothing was judged: the hook names the step and exits for a retry.
  expect(routed.status, output).toBe(75);
  expect(output).toContain('gate-runner: no verdict: remote-runner-unavailable: "eslint"');
  expect(linted()).toBe(0);
  // Without the dg-run key the same commit lints here, as before.
  writeFileSync(config, JSON.stringify({ ssh: "runner-alias" }));
  const local = run();
  expect(local.status, local.stdout + local.stderr).toBe(0);
  expect(local.stdout + local.stderr).not.toContain("test machine");
  expect(linted()).toBe(1);
}, 120_000);

// A routed step scans the lane's commits itself. Its launcher's owner evidence
// has to survive the hook's own processes, and the checkout's must not enter.
for (const mode of ["pre-commit", "pre-push"] as const) test(`a step ${mode} routes scans with the launcher's owner evidence and never with the checkout's dotenv`, () => {
  const f = hookFixture();
  const scans = path.join(f.tempRoot, "scans.jsonl"), config = path.join(f.tempRoot, "gate-runner.json");
  // The captured tree's own gate: it records the owner it was given and refuses,
  // so nothing is sent and no attempt is retried.
  writeFileSync(f.writablePath("scripts/privacy-publication-gate.ts"), `import { appendFileSync } from "node:fs";
if (process.env.FIXTURE_SCANS) appendFileSync(process.env.FIXTURE_SCANS, JSON.stringify(JSON.parse(process.env.LLV_REPOSITORY_PUBLICATION_IDENTITY || "null")?.env.GIT_AUTHOR_NAME ?? null) + "\\n");
process.exit(1);
`);
  writeFileSync(f.writablePath("shims/dg-run"), "#!/bin/sh\nexit 125\n", { mode: 0o755 });
  // Only a checkout that carries the gate runner is captured.
  mkdirSync(f.writablePath("scripts/gate-runner"), { recursive: true });
  writeFileSync(f.writablePath("scripts/gate-runner/README"), "runner\n");
  writeFileSync(f.writablePath("example.ts"), "export const value = 2;\n");
  f.git("add", "scripts/gate-runner/README", "scripts/privacy-publication-gate.ts", "shims/dg-run", "example.ts");
  if (mode === "pre-push") f.git("-c", "core.hooksPath=/dev/null", "commit", "-m", "lane work");
  writeFileSync(config, JSON.stringify({ ssh: "runner-alias", dgRun: { project: "fixture-gate" } }));
  const binding = (name: string) => {
    const address = ["4242+fixture-routed", "users.noreply.github.com"].join("@");
    return JSON.stringify({ policy: "repository", env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: address, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: address } });
  };
  mkdirSync(f.writablePath(".git/info"), { recursive: true });
  writeFileSync(f.writablePath(".git/info/exclude"), "/.env\n");
  writeFileSync(f.writablePath(".env"), `LLV_REPOSITORY_PUBLICATION_IDENTITY='${binding("Fixture Candidate")}'\n`);
  let runs = 0;
  const owners = (owner?: string) => {
    writeFileSync(scans, "");
    const env: Record<string, string | undefined> = { ...f.env, LLV_GATE_RUNNER_CONFIG: config, LLV_GATE_RUNNER_CACHE: path.join(f.tempRoot, `runner-cache-${++runs}`),
      TMPDIR: f.tempRoot, FIXTURE_SCANS: scans, BUN_OPTIONS: undefined, LLV_GATE_STATE_DIR: undefined, LLV_REPOSITORY_PUBLICATION_IDENTITY: owner };
    delete env.NODE_ENV;
    delete env.LLV_GATE_RUNNER;
    const result = spawnSync("bash", [`.githooks/${mode}`], { cwd: f.dir, env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 100_000 });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toContain("the privacy gate refused the shipment; nothing was sent");
    return [...new Set(readFileSync(scans, "utf8").trim().split("\n").map(line => JSON.parse(line)))];
  };
  expect(owners()).toEqual([null]);
  expect(owners(binding("Fixture Launcher"))).toEqual(["Fixture Launcher"]);
}, 220_000);
