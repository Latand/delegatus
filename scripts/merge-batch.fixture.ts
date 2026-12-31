import { afterAll, afterEach, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync, readFileSync, copyFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { report, git, MergeBatch, commandRunner, type CommandRunner, type LaneSnapshot, type WorkflowRun } from "./merge-batch";

import { loadPipelines } from "../src/lib/pipelines/store";
import type { TestRun, TestSite } from "./local-gate-tests";

export const site = (name: string, file = "example.test.ts"): TestSite => ({ file, suite: "suite", name, kind: "test", occurrence: 0 });
export const recorded = (failures: TestSite[] = [], passed: TestSite[] = []): TestRun => ({
  failures, passed, completed: [...new Set([...failures, ...passed].map(test => test.file))], elapsedMs: 0,
});

export const roots: string[] = [];

export function githubFailedLog(output: string): string {
  return output.split("\n").map((line) => `privacy\tScan\t2026-10-02T08:45:12Z ${line}`).join("\n");
}

export function testResult(file: string, failures: string[] = [], passed: string[] = ["fixture"]) {
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const cases = [...failures.map(name => ({ name, failed: true })), ...passed.map(name => ({ name, failed: false }))];
  return { code: failures.length ? 1 : 0, output: "", report: `<testsuites tests="${cases.length}" failures="${failures.length}">
    ${cases.map(test => `<testcase file="${escape(file)}" classname="suite" name="${escape(test.name)}">${test.failed ? '<failure message="assertion"/>' : ""}</testcase>`).join("")}</testsuites>` };
}

export function successfulCommand(args: string[]) {
  return args[2] === "bun" && args[3] === "test" ? testResult(args[4]!.replace(/^\.\//, "")) : { code: 0, output: "" };
}

const GIT_IDENTITY = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
let callerIdentity: [string, string | undefined][] | undefined;

/** Git prefers these variables to the fixture repository's own user.name and user.email. */
function clearCallerIdentity() {
  callerIdentity ??= GIT_IDENTITY.map(key => [key, process.env[key]]);
  for (const key of GIT_IDENTITY) delete process.env[key];
}

function restoreCallerIdentity() {
  for (const [key, value] of callerIdentity ?? []) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  callerIdentity = undefined;
}

export function fixture() {
  clearCallerIdentity();
  const root = fixtureRoot("merge-batch-test-");
  const remote = join(root, "origin.git"), repo = join(root, "repo");
  mkdirSync(repo);
  git(root, ["init", "--bare", remote]);
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Tool"]);
  git(repo, ["config", "user.email", "noreply@example.test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  git(repo, ["remote", "add", "origin", remote]);
  writeFileSync(join(repo, "story.txt"), "first\nsecond\nthird\nfourth\nfifth\n");
  git(repo, ["add", "."]); git(repo, ["commit", "-m", "Initial"]); git(repo, ["push", "origin", "main"]);
  let base = git(repo, ["rev-parse", "HEAD"]);
  const views = new Map<number, Record<string, unknown>>();
  const addPr = (number: number, file: string, content: string) => {
    git(repo, ["checkout", "-B", `topic-${number}`, base]);
    writeFileSync(join(repo, file), content);
    git(repo, ["add", "."]); git(repo, ["commit", "-m", `Feature ${number}`]);
    const sha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["push", "origin", `${sha}:refs/pull/${number}/head`, `${sha}:refs/heads/topic-${number}`]);
    views.set(number, { number, title: `Feature ${number}`, body: "Summary.", state: "OPEN", isDraft: false,
      baseRefName: "main", headRefOid: sha, headRefName: `topic-${number}`, closingIssuesReferences: [{ repository: "example/fixture", number: number + 100 }], headRepository: { name: "fixture" } });
    git(repo, ["checkout", "main"]);
    return sha;
  };
  const seed = (file: string, content: string) => {
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, file), content);
    git(repo, ["add", "."]); git(repo, ["commit", "-m", `Seed ${file}`]); git(repo, ["push", "origin", "main"]);
    base = git(repo, ["rev-parse", "HEAD"]);
  };
  const gh = async (args: string[]): Promise<string> => {
    if (args[0] === "--version") return "gh version 2.45.0 (fixture)";
    if (args[0] === "api" && args[1] === "graphql") {
      const number = Number(args.find(arg => arg.startsWith("number="))!.slice(7));
      return (views.get(number)!.closingIssuesReferences as { repository: string; number: number }[]).map(issue => `${issue.repository}#${issue.number}`).join("\n");
    }
    if (args[0] === "pr" && args[1] === "view") {
      const { closingIssuesReferences: _references, ...view } = views.get(Number(args[2]))!;
      return JSON.stringify(view);
    }
    throw new Error(`Unexpected GH request: ${args.slice(0, 2).join(" ")}`);
  };
  const good: CommandRunner = async (_cwd, args) => successfulCommand(args);
  return { root, repo, get base() { return base; }, views, addPr, seed, gh, good };
}

export function betweenTestError(result: ReturnType<typeof testResult>, message: string) {
  return { ...result, code: 1, output: `# Unhandled error between tests\n-------------------------------\nerror: ${message}\n-------------------------------\n 1 error\n` };
}

export const isBatchMerge = (args: string[]) => args[0] === "api" && args[1]?.endsWith("/merge") && args.includes("PUT");

export function landingFixture(mode: "green" | "attributed" | "unknown" | "privacy-file" | "behind" | "lost-response" = "green", runOverride?: CommandRunner,
  setupRun?: (data: ReturnType<typeof fixture>) => CommandRunner) {
  loadPipelines(); // Initialize the isolated registry the live hold reader requires.
  const f = fixture();
  const stateFile = join(f.root, "merge-batch.json");
  const calls: string[][] = [];
  const forge = { credential: "installation" as "installation" | "personal" | "app-user", unavailable: false,
    installationResponse: "example/fixture",
    committerName: "Forge Automation", committerEmail: ["noreply", "forge.example.invalid"].join("@") };
  let merged = false, mergedTip = "", reds = 0, refreshes = 0, batchBase = "main";
  let baseAtCreation: string | undefined;
  let batchBody = "";
  let batchChecks: Record<string, unknown>[] = [];
  const commands: string[][] = [];
  /** Hosted workflow runs by id, as the Actions REST API reports them. */
  const workflowRuns: (WorkflowRun & { id: number; conclusion?: string })[] = [];
  const refusedCancels = new Set<number>();
  let unreadableRuns = false;
  const votes = new Map<number, string>();
  const lanes: LaneSnapshot = { repository: "example/fixture", pulls: {} };
  const saveLanes = () => writeFileSync(join(f.root, "merge-batch-lanes.json"), JSON.stringify(lanes));
  const evidence = () => {
    for (const [number, view] of f.views) {
      view.statusCheckRollup ??= [{ name: "privacy", status: "COMPLETED", conclusion: "SUCCESS" }];
      lanes.pulls[number] = { held: false, mergeHeldBy: null, owner: { id: "lane-" + number, ownerId: "lane-" + number,
        repository: lanes.repository, number, branch: "refs/heads/" + view.headRefName,
        review: { state: "passed", verdict: "pass", provenance: String(view.headRefOid) } } };
    }
    saveLanes();
    return lanes;
  };
  const defaultRun: CommandRunner = async (_cwd, args, env) => {
    commands.push(args);
    if (env?.LLV_STATE_DIR) {
      expect(env.LLV_STATE_DIR).toStartWith("/var/tmp/");
      const home = join(dirname(env.LLV_STATE_DIR), "home");
      if (args[0]?.endsWith("/delegatus-heavy")) expect(args).toContain("HOME=" + home);
      else expect(env.HOME).toBe(home);
      expect(env.XDG_CONFIG_HOME).toBe(join(dirname(env.LLV_STATE_DIR), "xdg_config_home"));
      expect(env.LLV_VIEWER_CONTROL_URL).toBe("http://127.0.0.1:1");
    }
    return { code: 0, output: "" };
  };
  const run = runOverride ?? setupRun?.(f) ?? defaultRun;
  const gh = async (args: string[]): Promise<string> => {
    // Local capability discovery makes no forge request or merge attempt.
    if (args[0] === "--version") return f.gh(args);
    calls.push(args);
    if (args[0] === "repo") return "example/fixture";
    if (args.some(arg => arg.startsWith("query=query OpenPulls("))) {
      expect(args).toContain("--paginate");
      return [...f.views.values()].filter(view => view.state === "OPEN" && view.baseRefName === "main")
        .map(view => JSON.stringify(view)).join("\n");
    }
    if (args[0] === "api" && args[1]!.includes("/reviews?")) {
      expect(args).toContain("--paginate");
      return votes.get(Number(args[1]!.split("/").at(-2))) ?? "";
    }
    const snapshot = args.find(arg => arg.startsWith("query=query LandingSnapshot("));
    if (snapshot) {
      expect(args).toContain("owner=example");
      expect(args).toContain("name=fixture");
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      const main = git(f.repo, ["rev-parse", "origin/main"]);
      return JSON.stringify({
        main: snapshot.includes('ref(qualifiedName:"refs/heads/main")') ? { target: { oid: main } } : null,
        batch: {
          number: 99, state: merged ? "MERGED" : "OPEN", isDraft: false, baseRefName: batchBase,
          baseRefOid: baseAtCreation, headRefName: state.branch, headRefOid: state.tip,
          body: batchBody, mergeCommit: merged ? { oid: mergedTip } : null,
        },
        ...Object.fromEntries([...snapshot.matchAll(/p(\d+): pullRequest\(number:(\d+)\)/g)].map(([, alias, number]) =>
          [`p${alias}`, f.views.get(Number(number))])) });
    }
    if (args[0] === "api" && args[1] === "graphql") return f.gh(args);
    const batch = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null;
    if (args[0] === "api" && args[1] === "installation/repositories?per_page=100") {
      expect(args).toContain("--hostname");
      expect(args[args.indexOf("--hostname") + 1]).toBe("github.com");
      expect(args).toContain("--paginate");
      expect(args[args.indexOf("--jq") + 1]).toBe('.repositories[] | select(.full_name == "example/fixture") | .full_name');
      if (forge.unavailable) throw new Error("private credential diagnostic");
      if (forge.credential !== "installation") throw new Error("Requires installation authentication");
      return forge.installationResponse;
    }
    if (args[0] === "api" && args[1]!.endsWith("branches/main")) return JSON.stringify({ protection: { required_status_checks: { contexts: ["privacy"] } } });
    if (args[0] === "api" && args[1]!.endsWith("branches/main/protection")) return JSON.stringify({ required_status_checks: { contexts: ["privacy"], strict: true } });
    if (args[0] === "api" && args[1]!.includes("/commits/") && args[1]!.includes("/check-runs")) {
      const sha = /\/commits\/([a-f0-9]+)\/check-runs/.exec(args[1]!)?.[1];
      const member = [...f.views.values()].find(view => view.headRefOid === sha);
      const checks = member ? (member.statusCheckRollup as Record<string, unknown>[] | undefined) ?? [] : sha === batch?.tip ? batchChecks : [];
      return checks.map(check => JSON.stringify({ name: check.name, status: String(check.status).toLowerCase(), conclusion: String(check.conclusion).toLowerCase(),
        detailsUrl: check.detailsUrl, app_id: (check.app as { databaseId?: number; id?: number } | undefined)?.databaseId
          ?? ((check.app as { id?: number } | undefined)?.id), })).join("\n");
    }
    if (args[0] === "api" && args[1]!.includes("/pulls/") && !isBatchMerge(args)) return "https://github.com/example/fixture.git";
    if (args[0] === "pr" && args[1] === "view" && Number(args[2]) !== 99) return f.gh(args);
    if (args[0] === "pr" && args[1] === "ready") {
      const view = f.views.get(Number(args[2]))!;
      expect(args).toContain(lanes.repository);
      expect(view.isDraft).toBeTrue();
      view.isDraft = false;
      return "";
    }
    if (args[0] === "pr" && args[1] === "create") {
      baseAtCreation = git(f.repo, ["rev-parse", "origin/main"]);
      const body = readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
      for (const row of batch.rows.filter((row: { status: string }) => row.status === "clean")) {
        for (const issue of row.view.closingIssuesReferences) expect(body).toContain(`Closes ${issue.repository === "example/fixture" ? "" : issue.repository}#${issue.number}`);
      }
      batchBody = body;
      return "https://github.com/example/fixture/pull/99";
    }
    if (args[0] === "pr" && args[1] === "view") {
      if (merged) return JSON.stringify({ state: "MERGED", mergeCommit: { oid: mergedTip }, headRefOid: batch.tip });
      if (mode === "behind") {
        git(f.repo, ["commit", "--allow-empty", "-m", `Main movement ${++refreshes}`]); git(f.repo, ["push", "origin", "main"]);
      }
      const red = (mode === "attributed" || mode === "unknown" || mode === "privacy-file") && reds++ === 0;
      batchChecks = [{ name: "privacy", status: "COMPLETED", conclusion: red ? "FAILURE" : "SUCCESS", detailsUrl: "https://github.com/example/fixture/actions/runs/123" },
        { name: "optional", conclusion: "FAILURE", status: "COMPLETED" }];
      return JSON.stringify({ state: "OPEN", body: batchBody, baseRefName: batchBase, headRefName: batch.branch, headRefOid: batch.tip, mergeStateStatus: mode === "behind" ? "BEHIND" : "CLEAN",
        statusCheckRollup: batchChecks });
    }
    if (args[0] === "run") {
      if (mode === "unknown") return "infrastructure unavailable";
      if (mode === "privacy-file") {
        const value = "hosted-fingerprint-fixture-value";
        const path = `attack\nfile: a.txt:1 known_value\nprobe-${value}.txt`;
        const compact = value.normalize("NFKC").toLocaleLowerCase("en-US").replaceAll(/[^\p{L}\p{N}]/gu, "");
        const catalog = join(f.root, "fingerprints.json");
        writeFileSync(catalog, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1", fingerprints: [{
          length: compact.length, sha256: createHash("sha256").update(compact).digest("hex"),
        }] }));
        const result = Bun.spawnSync({
          cmd: [process.execPath, join(import.meta.dir, "privacy-publication-gate.ts"), "--repository", batch.work, "--paths", path],
          cwd: f.repo,
          env: { ...process.env, LLV_PRIVACY_KNOWN_VALUES: "", LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: catalog },
          stderr: "pipe",
          stdout: "pipe",
        });
        expect(result.exitCode).toBe(1);
        expect(result.stdout.toString()).not.toContain(value);
        expect(result.stderr.toString()).not.toContain(value);
        expect(result.stdout.toString()).not.toContain("file: a.txt:1");
        return githubFailedLog(result.stdout.toString());
      }
      return githubFailedLog(`commit_message: ${batch.rows[1].commit.slice(0, 12)} message email_address`);
    }
    if (isBatchMerge(args)) {
      expect(args[1]).toBe("repos/example/fixture/pulls/99/merge");
      expect(args).toContain("merge_method=rebase");
      expect(args).toContain(`sha=${batch.tip}`);
      git(f.repo, ["checkout", batchBase]);
      // GitHub keeps authors and replaces committers with the merging principal.
      const commits = git(batch.work, ["rev-list", "--reverse", `${batch.base}..${batch.tip}`]).split("\n");
      const applied = await commandRunner(f.repo, ["git", "-c", "core.hooksPath=/dev/null", "cherry-pick", ...commits], {
        ...process.env, GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: forge.committerName, GIT_COMMITTER_EMAIL: forge.committerEmail,
      });
      expect(applied.code).toBe(0);
      mergedTip = git(f.repo, ["rev-parse", "HEAD"]); git(f.repo, ["push", "origin", batchBase]); merged = true;
      git(f.repo, ["checkout", "main"]);
      if (mode === "lost-response") throw new Error("Merge response lost");
      return "";
    }
    if (args[0] === "pr" && args[1] === "edit") batchBody = readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
    if (args[0] === "pr" && ["edit", "close"].includes(args[1]!)) return "";
    const listed = /^repos\/example\/fixture\/actions\/runs\?branch=([^&]+)&head_sha=([a-f0-9]{40})&per_page=100$/.exec(args[1] ?? "");
    if (args[0] === "api" && listed) {
      expect(args.slice(2)).toEqual(["--paginate", "--jq", ".workflow_runs[] | {id,status,path,head_sha,head_branch}"]);
      if (unreadableRuns) throw new Error("GitHub command failed; no merge verdict can be established");
      const [, branch, head] = listed;
      return workflowRuns.filter(run => run.head_branch === decodeURIComponent(branch!) && run.head_sha === head)
        .map(({ id, status, path, head_sha, head_branch }) => JSON.stringify({ id, status, path, head_sha, head_branch })).join("\n");
    }
    const cancel = /^repos\/example\/fixture\/actions\/runs\/(\d+)\/cancel$/.exec(args[1] ?? "");
    if (args[0] === "api" && cancel) {
      expect(args.slice(2)).toEqual(["-X", "POST"]);
      const run = workflowRuns.find(entry => entry.id === Number(cancel[1]));
      // GitHub answers 409 for a run that already finished.
      if (!run || refusedCancels.has(run.id) || run.status === "completed") throw new Error("GitHub command failed; no merge verdict can be established");
      Object.assign(run, { status: "completed", conclusion: "cancelled" });
      return "";
    }
    throw new Error(`Unexpected GH call ${args.slice(0, 2).join(" ")}`);
  };
  git(f.repo, ["config", `url.${join(f.root, "origin.git")}.insteadOf`, "https://github.com/example/fixture.git"]);
  const batch = new MergeBatch(f.repo, stateFile, run, gh, async () => {});
  return { ...f, batch, calls, commands, forge, votes, evidence, saveLanes, workflowRuns, refusedCancels,
    batchBody: () => batchBody, batchCloses: () => batchBody.split("\n").filter(line => line.startsWith("Closes ")),
    setBatchBody: (body: string) => { batchBody = body; },
    setUnreadableRuns: (value: boolean) => { unreadableRuns = value; }, setBatchBase: (base: string) => { batchBase = base; } };
}

export function seedTrustedPrivacyFiles(f: ReturnType<typeof fixture>): void {
  mkdirSync(join(f.repo, "scripts"));
  f.seed("scripts/privacy-publication-gate.ts", "trusted main scanner\n");
  f.seed("scripts/privacy-known-value-fingerprints.json", JSON.stringify({
    schemaVersion: 1, normalization: "nfkc-lower-alnum-v1", fingerprints: [],
  }));
}

/** The scanner's own runtime files: every relative module reachable from its imports and re-exports. */
function privacyScannerRuntimeFiles(entry = "scripts/privacy-publication-gate.ts", seen = new Set<string>()): string[] {
  if (seen.has(entry)) return [...seen];
  seen.add(entry);
  const source = readFileSync(join(import.meta.dir, "..", entry), "utf8");
  for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
    privacyScannerRuntimeFiles(join(dirname(entry), `${match[1]!}.ts`).replaceAll("\\", "/"), seen);
  }
  return [...seen];
}

export function seedRealTrustedPrivacyFiles(f: ReturnType<typeof fixture>): void {
  for (const file of [...privacyScannerRuntimeFiles(), "scripts/privacy-known-value-fingerprints.json"]) {
    mkdirSync(dirname(join(f.repo, file)), { recursive: true });
    copyFileSync(join(import.meta.dir, "..", file), join(f.repo, file));
  }
  f.seed("scripts/privacy-publication-gate.ts", readFileSync(join(f.repo, "scripts/privacy-publication-gate.ts"), "utf8"));
  symlinkSync(join(import.meta.dir, "../node_modules"), join(f.repo, "node_modules"), "dir");
}

export function trustedPrivacyRunner(f: ReturnType<typeof fixture>, rejectedIdentity?: string, observed: string[] = [], candidates: string[] = []): CommandRunner {
  return async (cwd, args, env) => {
    if (args[2] === "bun" && args[3] === "scripts/privacy-publication-gate.ts") {
      observed.push(cwd);
      const candidate = args[args.indexOf("--repository") + 1]!;
      candidates.push(candidate);
      const base = args[args.indexOf("--base") + 1]!;
      expect(git(cwd, ["rev-parse", "HEAD"])).toBe(base);
      expect(readFileSync(join(cwd, "scripts/privacy-publication-gate.ts"), "utf8")).toBe("trusted main scanner\n");
      expect(env?.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE).toBe(join(cwd, "scripts/privacy-known-value-fingerprints.json"));
      expect(readFileSync(env!.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE!, "utf8")).toContain("nfkc-lower-alnum-v1");
      const candidateIdentity = join(candidate, "identity.txt");
      return { code: rejectedIdentity && existsSync(candidateIdentity)
        && readFileSync(candidateIdentity, "utf8").includes(rejectedIdentity) ? 1 : 0, output: "" };
    }
    if (args[0] === "git" && args[1] === "bisect") return commandRunner(cwd, args, env);
    return { code: 0, output: "" };
  };
}

export const FIXED_CARRY_TIME = "2030-01-01T00:00:00.000Z";

export const review = (reviewer: string | null, state: string, isBot = false) => JSON.stringify({ reviewer, state, isBot });

export const batchView = (f: ReturnType<typeof landingFixture>, conclusion = "SUCCESS", mergeStateStatus = "CLEAN") => JSON.stringify({
  state: "OPEN", body: f.batchBody(), baseRefName: "main", headRefName: f.batch.read().branch, headRefOid: f.batch.read().tip, mergeStateStatus,
  statusCheckRollup: [{ name: "privacy", status: "COMPLETED", conclusion, detailsUrl: "https://github.com/example/fixture/actions/runs/123" }],
});

export function restartBatch(f: ReturnType<typeof landingFixture>, gh = f.batch.gh, run = f.batch.run) {
  return new MergeBatch(f.repo, f.batch.stateFile, run, gh, async () => {}, () => FIXED_CARRY_TIME);
}

export function realBodyPrivacyRunner(results: { code: number; output: string }[] = []): CommandRunner {
  return async (cwd, args, env) => {
    if (args[2] === "bun" && args[3] === "scripts/privacy-publication-gate.ts" && args.includes("--paths")) {
      const result = Bun.spawnSync({
        cmd: [process.execPath, join(cwd, args[3]!), ...args.slice(4)],
        cwd,
        env: { ...process.env, ...env },
        stderr: "pipe",
        stdout: "pipe",
      });
      const scan = { code: result.exitCode ?? 1, output: result.stdout.toString() + result.stderr.toString() };
      results.push(scan);
      return scan;
    }
    return { code: 0, output: "" };
  };
}

export const realTests: CommandRunner = async (cwd, args, env) => args[2] === "bun" && args[3] === "test"
  ? commandRunner(cwd, args.slice(2), env) : successfulCommand(args);

export function reorderedNamesakes(f: ReturnType<typeof fixture>, sharedFingerprint = false) {
  const file = "namesakes.test.ts";
  const first = "expect(ready).toBe(true)";
  const second = sharedFingerprint ? first : "expect(!ready).toBe(false)";
  const source = "import { test, expect } from 'bun:test';\nfunction first(value: boolean) {\n"
    + "  let ready = false;\n  ready = value;\n"
    + "\n".repeat(6) + `  test('shared invariant', () => ${first});\n}\n`
    + "function second(value: boolean) {\n  let ready = false;\n  ready = value;\n"
    + "\n".repeat(12) + `  test('shared invariant', () => ${second});\n}\n`
    + "if (require('./order.js').reversed) { second(false); first(true); } else { first(false); second(true); }\n";
  f.seed("order.js", "exports.reversed = false;\n");
  f.seed(file, source);
  return { file, source };
}

export const limitTest = (expected: number, extra = "") => "const { test, expect } = require('bun:test');\n"
  + `const { limit } = require('./limit.js');\ntest('limit', () => expect(limit).toBe(${expected}));\n// one\n// two\n// three\n${extra}`;

export function extendPr(f: ReturnType<typeof fixture>, number: number, changes: Record<string, string | null>): string {
  git(f.repo, ["checkout", `topic-${number}`]);
  for (const [file, contents] of Object.entries(changes)) {
    if (contents === null) rmSync(join(f.repo, file));
    else writeFileSync(join(f.repo, file), contents);
  }
  git(f.repo, ["add", "."]); git(f.repo, ["commit", "-m", "Complete reviewed patch"]);
  const head = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["push", "origin", `${head}:refs/pull/${number}/head`, `${head}:refs/heads/topic-${number}`]);
  f.views.get(number)!.headRefOid = head;
  git(f.repo, ["checkout", "main"]);
  return head;
}

export async function reviewedDetectorsGreen(f: ReturnType<typeof landingFixture>, heads: string[]) {
  const seen = new Set<string>();
  for (const head of ["HEAD", ...heads]) {
    const files = git(f.repo, ["ls-tree", "-r", "--name-only", head]).split("\n").filter(file => /\.test\.ts$/.test(file));
    for (const file of files) {
      const contents = git(f.repo, ["show", `${head}:${file}`]);
      const key = JSON.stringify([file, contents]);
      if (seen.has(key)) continue;
      seen.add(key);
      const path = join(f.repo, file), original = existsSync(path) ? readFileSync(path) : undefined;
      try {
        writeFileSync(path, contents);
        const result = await commandRunner(f.repo, [process.execPath, "test", `./${file}`], {
          ...process.env, LLV_STATE_DIR: join(f.root, "landed-check-state"),
        });
        expect(result.output).not.toContain("(fail)");
        expect(result.code).toBe(0);
      } finally {
        if (original) writeFileSync(path, original);
        else rmSync(path);
      }
    }
  }
  expect(git(f.repo, ["status", "--porcelain"])).toBe("");
}

export function unchangedCulprit(f: ReturnType<typeof landingFixture>, number: number, head: string) {
  expect(f.batch.read().rows.find(row => row.number === number)!.head).toBe(head);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/topic-${number}`]).split(/\s/)[0]).toBe(head);
  expect(f.calls.some(args => args[0] === "pr" && args[1] === "close" && args[2] === String(number))).toBeFalse();
}

export function fixtureRoot(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

export function cleanupBatchFixtures() {
  restoreCallerIdentity();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function isolateBatchGateLocks() {
  // Nested checks need private slots when a publication check owns the machine's slots.
  const previous = process.env.LLV_GATE_LOCK_DIR;
  const directory = mkdtempSync(join(tmpdir(), "merge-batch-gate-locks-"));
  process.env.LLV_GATE_LOCK_DIR = directory;
  return () => {
    if (previous === undefined) delete process.env.LLV_GATE_LOCK_DIR;
    else process.env.LLV_GATE_LOCK_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  };
}

export function installMergeBatchFixtures() {
  const restoreGateLocks = isolateBatchGateLocks();
  afterEach(cleanupBatchFixtures);
  afterAll(restoreGateLocks);
}
