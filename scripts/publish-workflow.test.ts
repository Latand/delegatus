import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";

const workflow = readFileSync(
  join(import.meta.dir, "..", ".github", "workflows", "publish.yml"),
  "utf8",
);
const inventoryWorkflow = readFileSync(
  join(import.meta.dir, "..", ".github", "workflows", "prepare-npm-inventory.yml"),
  "utf8",
);

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("publication workflows parse and every embedded shell step passes bash -n", () => {
  for (const file of ["publish.yml", "macos-newcomer.yml"]) {
    const source = readFileSync(join(import.meta.dir, "..", ".github", "workflows", file), "utf8");
    const parsed = Bun.YAML.parse(source) as {
      jobs?: Record<string, {
        defaults?: { run?: { "working-directory"?: string } };
        steps?: { name?: string; run?: string; with?: { ref?: string; path?: string } }[];
      }>;
    };
    expect(parsed.jobs, `${file} has jobs`).toBeDefined();
    let shellSteps = 0;
    let readerJobs = 0;
    for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
      const steps = job.steps ?? [];
      const readerIndex = steps.findIndex(step => step.run?.includes("workflow-source/scripts/release-verify.ts"));
      if (readerIndex !== -1) {
        const checkoutIndex = steps.findIndex(step => step.with?.ref === "${{ github.workflow_sha }}" && step.with.path === "workflow-source");
        expect(checkoutIndex, `${file}/${jobName} checks out its workflow revision`).toBeGreaterThanOrEqual(0);
        expect(readerIndex, `${file}/${jobName} checks out the reader before use`).toBeGreaterThan(checkoutIndex);
        if (file === "publish.yml") {
          expect(steps[0]?.with?.path).toBe("release-source");
          expect(job.defaults?.run?.["working-directory"]).toBe(steps[0]?.with?.path);
        }
        readerJobs += 1;
      }
      for (const step of steps) {
        if (step.run === undefined) continue;
        const result = spawnSync("bash", ["-n"], { input: step.run, encoding: "utf8" });
        expect(result.status, `${file}/${jobName}/${step.name ?? "run"}: ${result.stderr}`).toBe(0);
        // A job that runs inside the release checkout reaches the workflow
        // revision's scripts from the workspace root, never from inside it.
        const workingDirectory = job.defaults?.run?.["working-directory"] ?? ".";
        for (const [reference] of step.run.matchAll(/(?:\.\.\/)*workflow-source\/scripts\/[\w.-]+/g)) {
          const resolved = posix.normalize(posix.join(workingDirectory, reference));
          expect(resolved, `${file}/${jobName}/${step.name ?? "run"} resolves ${reference} from ${workingDirectory}`)
            .toBe(`workflow-source/scripts/${posix.basename(reference)}`);
          expect(existsSync(join(import.meta.dir, posix.basename(reference))), `${reference} exists`).toBe(true);
        }
        shellSteps += 1;
      }
    }
    expect(readerJobs, `${file} has a registry-reader job`).toBeGreaterThan(0);
    expect(shellSteps, `${file} has shell steps`).toBeGreaterThan(0);
  }
});

function workflowStepScript(stepName: string): string {
  const lines = workflow.split("\n");
  const stepStart = lines.findIndex(
    (line) => line.trim() === `- name: ${stepName}`,
  );
  if (stepStart === -1)
    throw new Error(`Workflow step is missing: ${stepName}`);

  const nextStep = lines.findIndex(
    (line, index) => index > stepStart && /^ {6}- /.test(line),
  );
  const stepEnd = nextStep === -1 ? lines.length : nextStep;
  const runStart = lines.findIndex(
    (line, index) =>
      index > stepStart && index < stepEnd && line.trim() === "run: |",
  );
  if (runStart === -1)
    throw new Error(`Workflow step has no multiline script: ${stepName}`);

  const runIndent = (lines[runStart].match(/^ */)?.[0].length ?? 0) + 2;
  const prefix = " ".repeat(runIndent);
  const script: string[] = [];
  for (const line of lines.slice(runStart + 1, stepEnd)) {
    if (line.length === 0) {
      script.push("");
      continue;
    }
    if (!line.startsWith(prefix)) break;
    script.push(line.slice(runIndent));
  }
  return script.join("\n");
}

const verifyPublishedPackage = workflowStepScript(
  "Verify published package version",
);
const publishPackage = workflowStepScript("Publish package with OIDC").replace(
  /\$\{\{\s*steps\.package\.outputs\.tarball\s*\}\}/g,
  "$NPM_TEST_TARBALL",
);

test.each(["preflight", "verify", "macOS"] as const)("fresh registry CLI drives the %s workflow step", step => {
  const mac = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/macos-newcomer.yml", import.meta.url), "utf8")) as {
    jobs: { newcomer: { steps: { name?: string; run?: string }[] } };
  };
  const script = step === "macOS"
    ? mac.jobs.newcomer.steps.find(s => s.name === "Prepare checkout tarball or exact npm release")!.run!
    : workflowStepScript(step === "preflight" ? "Check npm registry" : "Verify published package version");
  for (const scenario of ["published", "missing", "delayed", "error", "malformed", "invalid-metadata", "missing-field", "network"] as const) {
    const directory = mkdtempSync(join(tmpdir(), "release-registry-cli-"));
    temporaryDirectories.push(directory);
    const checkout = step === "macOS" ? directory : join(directory, "release-source");
    for (const child of ["bin", "workflow-source/scripts", "home", "config", "state", "tmp"]) mkdirSync(join(directory, child), { recursive: true });
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "fixture-package", version: "1.2.3" }));
    // Model a release checkout whose reader predates --registry-view. The
    // workflow must run the reader checked out from its own revision instead.
    writeFileSync(
      join(checkout, "scripts/release-verify.ts"),
      [
        'await Bun.write("old-release-reader-used", "yes");',
        'console.error("expected a v-prefixed release version");',
        "process.exit(1);",
      ].join("\n"),
    );
    copyFileSync(join(import.meta.dir, "release-verify.ts"), join(directory, "workflow-source/scripts/release-verify.ts"));
    const preload = join(directory, "registry.ts");
    writeFileSync(preload, `import fs from "node:fs";
AbortSignal.timeout = milliseconds => {
  fs.appendFileSync("timeouts", String(milliseconds) + "\\n");
  return new AbortController().signal;
};
globalThis.fetch = async (url, options) => {
  const target = String(url);
  fs.appendFileSync("reads", target + "\\n");
  const reads = fs.readFileSync("reads", "utf8").trim().split("\\n").length;
  if (!options?.signal) throw new Error("missing request timeout");
  if (${JSON.stringify(scenario)} === "network") throw new Error("synthetic registry network failure");
  if (${JSON.stringify(scenario)} === "error") return new Response("unavailable", { status: 503 });
  if (${JSON.stringify(scenario)} === "malformed") return new Response("invalid JSON");
  if (${JSON.stringify(scenario)} === "invalid-metadata") return Response.json(null);
  if (${JSON.stringify(scenario)} === "missing-field") return Response.json({});
  if (${JSON.stringify(scenario)} === "missing" || ${JSON.stringify(scenario)} === "delayed" && reads === 1) return new Response("absent", { status: 404 });
  if (target.endsWith("/dist-tags")) return Response.json({ latest: "1.2.3" });
  if (target.endsWith("/1.2.3")) return Response.json({ version: "1.2.3", dist: { integrity: "sha512-fixture-integrity" } });
  // The package document deliberately remains stale after publication.
  return Response.json({ versions: { "1.2.2": { version: "1.2.2" } }, "dist-tags": { latest: "1.2.2" } });
};
`);
    writeFileSync(join(directory, "bin/bun"), '#!/bin/sh\nexec "$REGISTRY_TEST_BUN" --preload "$REGISTRY_TEST_PRELOAD" "$@"\n');
    writeFileSync(join(directory, "bin/npm"), '#!/bin/sh\necho "unexpected npm read" >&2\nexit 99\n');
    writeFileSync(join(directory, "bin/sleep"), '#!/bin/sh\nprintf "%s\\n" "$1" >> sleeps\n');
    for (const command of ["bun", "npm", "sleep"]) chmodSync(join(directory, "bin", command), 0o755);
    const output = join(directory, "output");
    const result = spawnSync("bash", ["-c", script], { cwd: checkout, encoding: "utf8", timeout: 30_000, env: {
      ...process.env, PATH: `${join(directory, "bin")}:${process.env.PATH}`, HOME: join(directory, "home"),
      XDG_CONFIG_HOME: join(directory, "config"), LLV_STATE_DIR: join(directory, "state"), TMPDIR: join(directory, "tmp"),
      RUNNER_TEMP: directory, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(directory, "summary"),
      REGISTRY_TEST_BUN: process.execPath, REGISTRY_TEST_PRELOAD: preload,
      PACKAGE_NAME: "fixture-package", PACKAGE_VERSION: "1.2.3", PUBLISHED_THIS_RUN: "true", PUBLISH_TAG: "latest",
      EXPECTED_INTEGRITY: "sha512-fixture-integrity", RELEASE_REF: "refs/tags/v1.2.3", RELEASE_NAME: "v1.2.3",
    } });
    const failed = ["error", "malformed", "invalid-metadata", "missing-field", "network"].includes(scenario) || step === "macOS" && scenario === "missing";
    expect(result.status, `${step}/${scenario}: ${result.stderr}`).toBe(failed ? 1 : 0);
    expect(existsSync(join(checkout, "old-release-reader-used")), `${step}/${scenario} used the release checkout reader`).toBe(false);
    const reads = linesFrom(join(checkout, "reads"));
    expect(reads.length).toBeGreaterThan(0);
    expect(linesFrom(join(checkout, "timeouts"))).toEqual(reads.map(() => step === "macOS" ? "5000" : "30000"));
    expect(reads.every(url => url.endsWith("/1.2.3") || url.endsWith("/dist-tags"))).toBe(true);
    if (step !== "macOS" && failed) expect(reads).toHaveLength(1);
    if (step !== "macOS" && scenario === "error") expect(result.stderr).toContain("E503");
    if (step === "preflight" && scenario === "missing") expect(linesFrom(output)).toContain("exists=false");
    if (step === "preflight" && scenario === "published") expect(linesFrom(output)).toContain("exists=true");
    if (step === "verify" && scenario === "missing") expect(linesFrom(output)).toContain("visibility=pending");
    if (step === "macOS") {
      expect(reads).toHaveLength(scenario === "published" ? 1 : scenario === "delayed" ? 2 : 60);
      if (!failed) expect(linesFrom(output)).toContain("target=delegatus-cli@1.2.3");
    }
  }
}, 60_000);

type VerifyScenario = {
  expectedIntegrity?: string;
  integritySequence?: string;
  publishedThisRun?: boolean;
  registryIntegrity?: string;
  sequence: string;
  tagSequence?: string;
  tagVersion?: string;
};

function linesFrom(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

function installNodeEvalShim(bin: string): void {
  const node = join(bin, "node");
  writeFileSync(
    node,
    [
      "#!/bin/sh",
      'if [ "$1" != "-e" ]; then exit 93; fi',
      'script="$2"',
      "shift 2",
      'exec "$NPM_TEST_BUN" -e "$script" "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(node, 0o755);
}

function runVerifyScenario({
  expectedIntegrity = "sha512-fixture-integrity",
  integritySequence = "configured",
  publishedThisRun = true,
  registryIntegrity = "sha512-fixture-integrity",
  sequence,
  tagSequence = "configured",
  tagVersion = "1.2.3",
}: VerifyScenario) {
  const directory = mkdtempSync(join(tmpdir(), "llv-publish-verify-"));
  temporaryDirectories.push(directory);
  const bin = join(directory, "bin");
  const home = join(directory, "home");
  const config = join(directory, "config");
  const state = join(directory, "state");
  const runner = join(directory, "runner");
  const temporary = join(directory, "tmp");
  const checkout = join(directory, "release-source");
  mkdirSync(bin);
  mkdirSync(join(checkout, "scripts"), { recursive: true });
  mkdirSync(join(directory, "workflow-source", "scripts"), { recursive: true });
  mkdirSync(home);
  mkdirSync(config);
  mkdirSync(state);
  mkdirSync(runner);
  mkdirSync(temporary);

  const calls = join(directory, "npm-calls");
  const counter = join(directory, "npm-version-count");
  const sleeps = join(directory, "sleep-calls");
  const output = join(directory, "github-output");
  const summary = join(directory, "github-summary");
  const npm = join(bin, "bun");
  writeFileSync(
    npm,
    [
      "#!/bin/sh",
      'if [ "$1" != "../workflow-source/scripts/release-verify.ts" ] || [ "$2" != "--registry-view" ]; then exec "$NPM_TEST_BUN" "$@"; fi',
      'shift 2; set -- view "$@"',
      'printf \'%s\\n\' "$*" >> "$NPM_TEST_CALLS"',
      'if [ "$1" != "view" ]; then exit 90; fi',
      "next_response() {",
      '  counter="$1"',
      '  sequence="$2"',
      "  count=0",
      '  if [ -f "$counter" ]; then count="$(cat "$counter")"; fi',
      "  count=$((count + 1))",
      '  printf \'%s\\n\' "$count" > "$counter"',
      '  printf \'%s\\n\' "$sequence" | awk -F, -v field="$count" \'{ value = $field; if (value == "") value = $NF; print value }\'',
      "}",
      'case "$3" in',
      "  version)",
      '    response="$(next_response "${NPM_TEST_COUNTER}-version" "$NPM_TEST_SEQUENCE")"',
      '    case "$response" in',
      "      404) printf 'npm error code E404\\n' >&2; exit 1 ;;",
      "      fatal) printf 'npm error code E403 synthetic registry refusal\\n' >&2; exit 43 ;;",
      '      visible) printf \'"%s"\\n\' "$NPM_TEST_VERSION" ;;',
      "      *) exit 92 ;;",
      "    esac",
      "    ;;",
      "  dist-tags)",
      '    response="$(next_response "${NPM_TEST_COUNTER}-tag" "$NPM_TEST_TAG_SEQUENCE")"',
      '    case "$response" in',
      "      404) printf 'npm error code E404\\n' >&2; exit 1 ;;",
      "      fatal) printf 'npm error code E503 synthetic tag refusal\\n' >&2; exit 44 ;;",
      '      configured) printf \'{"%s":"%s"}\\n\' "$NPM_TEST_TAG" "$NPM_TEST_TAG_VERSION" ;;',
      '      visible) printf \'{"%s":"%s"}\\n\' "$NPM_TEST_TAG" "$NPM_TEST_VERSION" ;;',
      "      *) exit 92 ;;",
      "    esac",
      "    ;;",
      "  dist.integrity)",
      '    response="$(next_response "${NPM_TEST_COUNTER}-integrity" "$NPM_TEST_INTEGRITY_SEQUENCE")"',
      '    case "$response" in',
      "      404) printf 'npm error code E404\\n' >&2; exit 1 ;;",
      "      fatal) printf 'npm error code E500 synthetic integrity refusal\\n' >&2; exit 45 ;;",
      '      configured) printf \'"%s"\\n\' "$NPM_TEST_REGISTRY_INTEGRITY" ;;',
      "      *) exit 92 ;;",
      "    esac",
      "    ;;",
      "  *) exit 91 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(npm, 0o755);
  writeFileSync(
    join(checkout, "scripts", "release-verify.ts"),
    [
      'await Bun.write("old-release-reader-used", "yes");',
      'console.error("expected a v-prefixed release version");',
      "process.exit(1);",
    ].join("\n"),
  );
  copyFileSync(
    join(import.meta.dir, "release-verify.ts"),
    join(directory, "workflow-source", "scripts", "release-verify.ts"),
  );
  installNodeEvalShim(bin);

  const sleep = join(bin, "sleep");
  writeFileSync(
    sleep,
    '#!/bin/sh\nprintf \'%s\\n\' "$1" >> "$NPM_TEST_SLEEPS"\n',
  );
  chmodSync(sleep, 0o755);

  const result = Bun.spawnSync({
    cmd: ["bash", "-c", verifyPublishedPackage],
    cwd: checkout,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      XDG_CONFIG_HOME: config,
      LLV_STATE_DIR: state,
      TMPDIR: temporary,
      RUNNER_TEMP: runner,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      PACKAGE_NAME: "fixture-package",
      PACKAGE_VERSION: "1.2.3",
      PUBLISHED_THIS_RUN: publishedThisRun ? "true" : "false",
      PUBLISH_TAG: "latest",
      EXPECTED_INTEGRITY: expectedIntegrity,
      NPM_TEST_CALLS: calls,
      NPM_TEST_COUNTER: counter,
      NPM_TEST_SLEEPS: sleeps,
      NPM_TEST_SEQUENCE: sequence,
      NPM_TEST_TAG_SEQUENCE: tagSequence,
      NPM_TEST_INTEGRITY_SEQUENCE: integritySequence,
      NPM_TEST_VERSION: "1.2.3",
      NPM_TEST_TAG: "latest",
      NPM_TEST_TAG_VERSION: tagVersion,
      NPM_TEST_REGISTRY_INTEGRITY: registryIntegrity,
      NPM_TEST_BUN: process.execPath,
    },
    stderr: "pipe",
    stdout: "pipe",
  });

  return {
    calls: linesFrom(calls),
    exitCode: result.exitCode,
    outputs: linesFrom(output),
    sleeps: linesFrom(sleeps),
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString(),
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
  };
}

test("tag pushes and manual recovery checkout the requested immutable release tag", () => {
  expect(workflow).toContain('      - "v*"');
  expect(workflow).toContain("  workflow_dispatch:");
  expect(workflow).toContain("      tag:");
  expect(workflow).toContain("        required: true");
  expect(workflow).toContain(
    "RELEASE_TAG: ${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref_name }}",
  );
  expect(workflow).toContain("ref: refs/tags/${{ env.RELEASE_TAG }}");
  expect(workflow).toContain("fetch-depth: 0");
});

test("publication verifies the immutable tag identity before installing dependencies", () => {
  const verification = workflow.indexOf("name: Verify immutable release tag");
  const install = workflow.indexOf("node ../workflow-source/scripts/ci-install.mjs");

  expect(verification).toBeGreaterThan(-1);
  expect(verification).toBeLessThan(install);
  expect(workflow).toContain('if [[ ! "$RELEASE_TAG" =~ ^v');
  expect(workflow).toContain('package_version="$(node -p "require(\'./package.json\').version")"');
  expect(workflow).toContain('tag_object="$(git rev-parse --verify "refs/tags/${RELEASE_TAG}")"');
  expect(workflow).toContain('tag_type="$(git cat-file -t "$tag_object")"');
  expect(workflow).toContain('tag_commit="$(git rev-parse --verify "refs/tags/${RELEASE_TAG}^{commit}")"');
  expect(workflow).toContain('checkout_commit="$(git rev-parse --verify HEAD)"');
  expect(workflow).toContain('git ls-remote origin "refs/tags/${RELEASE_TAG}" "refs/tags/${RELEASE_TAG}^{}"');
  expect(workflow).toContain('if [ "$tag_object" != "$remote_tag_object" ] || [ "$tag_commit" != "$remote_tag_commit" ]; then');
  expect(workflow).toContain('if [ "$checkout_commit" != "$tag_commit" ]; then');
});

test("the exact npm package is built before a narrow hermetic release gate", () => {
  const packageStep = workflow.indexOf("name: Build and inspect npm package");
  const releaseGate = workflow.indexOf("name: Run hermetic release gate");

  expect(packageStep).toBeGreaterThan(-1);
  expect(releaseGate).toBeGreaterThan(packageStep);
  expect(workflow).toContain('npm pack --pack-destination "$package_dir"');
  const inventoryDownload = workflow.indexOf("name: Download prepare archive inventory");
  const inventoryGuard = workflow.indexOf("bun ../workflow-source/scripts/verify-pack-inventory.ts");
  expect(inventoryDownload).toBeGreaterThan(-1);
  expect(inventoryDownload).toBeLessThan(packageStep);
  expect(inventoryGuard).toBeGreaterThan(packageStep);
  expect(inventoryGuard).toBeLessThan(releaseGate);
  expect(workflow).toContain("package/bin/cli.mjs");
  expect(workflow).toContain("package/bin/mcp-server.mjs");
  expect(workflow).toContain("package/dist/mcp-server.mjs");
  expect(workflow).toContain("package/dist/standalone/server.js");
  expect(workflow).toContain('node "$extract_dir/package/bin/cli.mjs" --version');
  // The packed manifest names the release commit in the field a packaged
  // install's updater reads, checked before anything is published.
  const revisionGate = workflow.indexOf('node scripts/package-revision.mjs --verify "$extract_dir/package/package.json" "$(git rev-parse HEAD)"');
  expect(revisionGate).toBeGreaterThan(packageStep);
  expect(revisionGate).toBeLessThan(workflow.indexOf("name: Publish package with OIDC"));
  expect(workflow).toContain(
    "bun test ./bin/server-runtime.test.ts ./bin/mcp-server.test.ts ./docs/media/issue-626/evidence.test.ts",
  );
  expect(workflow).not.toMatch(/^\s*- run: bun test\s*$/m);
  expect(workflow).not.toContain("deepen-to-evidence-revision.sh");
});

test("the exact tarball must pass installed MCP and audio smoke before publishing", () => {
  const name = "Verify installed package MCP tools and audio before publication";
  const smoke = workflowStepScript(name);
  expect(smoke).toContain('bash scripts/gate-slot.sh bun scripts/npm-package-smoke.mjs --mcp-assets "$PACKAGE_TARBALL"');
  expect(workflow.indexOf(`- name: ${name}`)).toBeGreaterThan(workflow.indexOf("- name: Build and inspect npm package"));
  expect(workflow.indexOf(`- name: ${name}`)).toBeLessThan(workflow.indexOf("- name: Publish package with OIDC"));
  expect(workflow).toContain("PACKAGE_TARBALL: ${{ steps.package.outputs.tarball }}");
  expect(smoke).toContain("set -euo pipefail");
});

test("registry preflight makes trusted publication idempotent and verifies the result", () => {
  const preflight = workflow.indexOf("name: Check npm registry");
  const packageStep = workflow.indexOf("name: Build and inspect npm package");
  const publish = workflow.indexOf("name: Publish package with OIDC");
  const verify = workflow.indexOf("name: Verify published package version");

  expect(workflow).toContain(
    "group: npm-publish-${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref_name }}",
  );
  expect(preflight).toBeGreaterThan(-1);
  expect(preflight).toBeLessThan(packageStep);
  expect(workflow).toContain('bun ../workflow-source/scripts/release-verify.ts --registry-view "${package_name}@${package_version}" version --json');
  expect(workflow).toContain("ref: ${{ github.workflow_sha }}");
  expect(workflow).toContain("path: workflow-source");
  expect(workflow).toContain("bun-version-file: release-source/package.json");
  expect(workflow).toContain("name: Locate the exact-SHA prepare run");
  expect(workflow).toContain("name: Attach the integrated commit inventory");
  expect(workflow).toContain('gh release upload "$RELEASE_TAG" "$inventory" --clobber');
  expect(workflow).toContain("grep -q 'E404'");
  expect(workflow).toContain("if: steps.registry.outputs.exists == 'false'");
  expect(publish).toBeGreaterThan(packageStep);
  expect(workflow).toContain('npm publish "${{ steps.package.outputs.tarball }}"');
  expect(verify).toBeGreaterThan(publish);
  expect(workflow).toContain("id-token: write");
  expect(workflow).not.toContain("NODE_AUTH_TOKEN");
});

test("publication captures the integrity printed for the exact tarball and tag", () => {
  const directory = mkdtempSync(join(tmpdir(), "llv-publish-output-"));
  temporaryDirectories.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const calls = join(directory, "npm-calls");
  const output = join(directory, "github-output");
  const tarball = join(directory, "fixture-package.tgz");
  const npm = join(bin, "npm");
  writeFileSync(
    npm,
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$*" >> "$NPM_TEST_CALLS"',
      'printf \'{"fixture-package":{"name":"fixture-package","version":"1.2.3","integrity":"sha512-fixture-integrity"}}\\n\'',
      "",
    ].join("\n"),
  );
  chmodSync(npm, 0o755);
  installNodeEvalShim(bin);

  const result = Bun.spawnSync({
    cmd: ["bash", "-c", publishPackage],
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_OUTPUT: output,
      PACKAGE_NAME: "fixture-package",
      PACKAGE_VERSION: "1.2.3",
      PUBLISH_TAG: "latest",
      NPM_TEST_BUN: process.execPath,
      NPM_TEST_CALLS: calls,
      NPM_TEST_TARBALL: tarball,
      RUNNER_TEMP: directory,
    },
    stderr: "pipe",
    stdout: "pipe",
  });

  expect(result.exitCode).toBe(0);
  expect(linesFrom(calls)).toEqual([`publish ${tarball} --tag latest --json`]);
  expect(linesFrom(output)).toEqual([
    "integrity=sha512-fixture-integrity",
    "tag=latest",
  ]);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("");
});

test("publish verification backs off through E404 before checking tag and integrity", () => {
  const result = runVerifyScenario({ sequence: "404,404,visible" });

  expect(result.exitCode).toBe(0);
  expect(
    result.calls.filter((call) => call.endsWith(" version --json")),
  ).toHaveLength(3);
  expect(result.calls.some((call) => call.endsWith(" dist-tags --json"))).toBe(
    true,
  );
  expect(
    result.calls.some((call) => call.endsWith(" dist.integrity --json")),
  ).toBe(true);
  expect(result.sleeps).toEqual(["5", "10"]);
  expect(result.outputs).toContain("visibility=visible");
  expect(result.stdout).toContain(
    "Verified fixture-package@1.2.3, dist-tag latest, and dist.integrity",
  );
  expect(result.stderr).toBe("");
});

test("publish verification retries E404 while integrity metadata propagates", () => {
  const result = runVerifyScenario({
    integritySequence: "404,configured",
    sequence: "visible",
  });

  expect(result.exitCode).toBe(0);
  expect(
    result.calls.filter((call) => call.endsWith(" version --json")),
  ).toHaveLength(2);
  expect(
    result.calls.filter((call) => call.endsWith(" dist.integrity --json")),
  ).toHaveLength(2);
  expect(result.sleeps).toEqual(["5"]);
  expect(result.outputs).toContain("visibility=visible");
});

test("publish verification retries E404 while the dist-tag propagates", () => {
  const result = runVerifyScenario({
    sequence: "visible",
    tagSequence: "404,configured",
  });

  expect(result.exitCode).toBe(0);
  expect(
    result.calls.filter((call) => call.endsWith(" version --json")),
  ).toHaveLength(2);
  expect(
    result.calls.filter((call) => call.endsWith(" dist-tags --json")),
  ).toHaveLength(2);
  expect(result.sleeps).toEqual(["5"]);
  expect(result.outputs).toContain("visibility=visible");
});

test("an already-published visible version passes without a publish integrity output", () => {
  const result = runVerifyScenario({
    expectedIntegrity: "",
    publishedThisRun: false,
    sequence: "visible",
  });

  expect(result.exitCode).toBe(0);
  expect(result.outputs).toContain("visibility=visible");
  expect(
    result.calls.some((call) => call.endsWith(" dist.integrity --json")),
  ).toBe(true);
});

test("publish verification fails on the first non-E404 registry error", () => {
  const result = runVerifyScenario({ sequence: "fatal" });

  expect(result.exitCode).toBe(43);
  expect(result.calls).toHaveLength(1);
  expect(result.sleeps).toEqual([]);
  expect(result.stderr).toContain("E403 synthetic registry refusal");
});

test("publish verification fails immediately on a non-E404 dist-tag error", () => {
  const result = runVerifyScenario({ sequence: "visible", tagSequence: "fatal" });

  expect(result.exitCode).toBe(44);
  expect(result.sleeps).toEqual([]);
  expect(result.calls).toHaveLength(2);
  expect(result.stderr).toContain("E503 synthetic tag refusal");
});

test("publish verification fails immediately on a non-E404 integrity error", () => {
  const result = runVerifyScenario({
    integritySequence: "fatal",
    sequence: "visible",
  });

  expect(result.exitCode).toBe(45);
  expect(result.sleeps).toEqual([]);
  expect(result.calls).toHaveLength(3);
  expect(result.stderr).toContain("E500 synthetic integrity refusal");
});

test("a successful publish timeout reports a pending visibility outcome", () => {
  const result = runVerifyScenario({ sequence: "404" });

  expect(result.exitCode).toBe(0);
  expect(
    result.calls.filter((call) => call.endsWith(" version --json")),
  ).toHaveLength(11);
  expect(result.sleeps).toEqual([
    "5",
    "10",
    "20",
    "30",
    "45",
    "60",
    "75",
    "90",
    "120",
    "120",
  ]);
  expect(result.outputs).toContain("visibility=pending");
  expect(result.stdout).toContain("Published, not yet visible");
  expect(result.summary).toContain("Published, not yet visible");
});

test("publish verification rejects a dist-tag that points elsewhere", () => {
  const result = runVerifyScenario({
    sequence: "visible",
    tagVersion: "1.2.2",
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "dist-tag latest points at 1.2.2, expected 1.2.3",
  );
});

test("publish verification rejects registry integrity drift", () => {
  const result = runVerifyScenario({
    registryIntegrity: "sha512-other-fixture-integrity",
    sequence: "visible",
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "dist.integrity does not match the published tarball",
  );
});

type PublicationJob = {
  needs?: string;
  permissions: Record<string, string>;
  steps: { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }[];
};

test("npm and GitHub Release independently depend only on immutable tag verification", () => {
  const parsed = Bun.YAML.parse(workflow) as {
    jobs: Record<string, PublicationJob>;
    on: { push: { tags: string[] }; workflow_dispatch: { inputs: { tag: { required: boolean } } } };
  };
  expect(parsed.on.push.tags).toEqual(["v*"]);
  expect(parsed.on.workflow_dispatch.inputs.tag.required).toBe(true);
  expect(parsed.jobs.publish.needs).toBe("verify-tag");
  expect(parsed.jobs.publish.steps[0].with?.ref).toBe("${{ needs.verify-tag.outputs.revision }}");
  expect(parsed.jobs.publish.steps.find(step => step.uses === "oven-sh/setup-bun@v2")?.with?.["bun-version-file"])
    .toBe("release-source/package.json");
  expect(parsed.jobs["verify-tag"].steps[0].with?.ref).toBe("refs/tags/${{ env.RELEASE_TAG }}");
  expect(workflow).toContain("RELEASE_TAG: ${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref_name }}");
  expect(parsed.jobs["github-release"].needs).toBe("verify-tag");
  expect(parsed.jobs["verify-tag"].needs).toBeUndefined();
  expect(parsed.jobs["verify-tag"].steps.some(step => step.name === "Verify immutable release tag")).toBe(true);
  expect(parsed.jobs["verify-tag"].permissions).toEqual({ contents: "read" });
  expect(parsed.jobs.publish.permissions).toEqual({ contents: "read", "id-token": "write" });
  const release = parsed.jobs["github-release"];
  expect(release.permissions).toEqual({ contents: "write", actions: "read" });
  expect(release.steps[0].with).toEqual({
    ref: "${{ needs.verify-tag.outputs.revision }}",
    "persist-credentials": false,
  });
  expect(release.steps.find(step => step.name === "Publish GitHub Release")?.env).toEqual({
    GH_TOKEN: "${{ github.token }}",
    GH_REPO: "${{ github.repository }}",
  });
  // Package commands in command position; the inventory asset and run title
  // may name npm without running it.
  const packageCommand = /(?:^|[;&|(]|\$\()\s*(?:npm|npx|bunx|bun\s+(?:install|add|x)\b|node\s+\S*ci-install\.mjs)/m;
  for (const command of ["npm ci", "  bun install --frozen-lockfile", "x=$(npx foo)", "node ../workflow-source/scripts/ci-install.mjs"]) {
    expect(packageCommand.test(command), command).toBe(true);
  }
  expect(packageCommand.test('title="Prepare npm inventory $REV"')).toBe(false);
  expect(release.steps.some(step => packageCommand.test(step.run ?? ""))).toBe(false);
});

test("the pre-tag inventory workflow packs and uploads the requested integrated SHA", () => {
  const parsed = Bun.YAML.parse(inventoryWorkflow) as {
    on: { workflow_dispatch: { inputs: { revision: { required: boolean } } } };
    jobs: { prepare: { steps: { uses?: string; run?: string; with?: Record<string, unknown> }[] } };
  };
  expect(parsed.on.workflow_dispatch.inputs.revision.required).toBe(true);
  expect(inventoryWorkflow).toContain("ref: ${{ inputs.revision }}");
  expect(inventoryWorkflow).toContain('npm pack --pack-destination "$package_dir"');
  expect(inventoryWorkflow).toContain('node scripts/package-revision.mjs --verify');
  expect(inventoryWorkflow).toContain("bun-version-file: release-source/package.json");
  expect(parsed.jobs.prepare.steps.some(step =>
    step.uses === "actions/upload-artifact@v4" && step.with?.name === "npm-prepare-${{ inputs.revision }}",
  )).toBe(true);
});

function githubReleaseFixture(changelog: string, tag = "v1.2.3", refusal = false) {
  const directory = mkdtempSync(join(tmpdir(), "llv-github-release-"));
  temporaryDirectories.push(directory);
  for (const child of ["bin", "home", "config", "state", "tmp"]) mkdirSync(join(directory, child));
  writeFileSync(join(directory, "CHANGELOG.md"), changelog);
  const node = Bun.which("node");
  if (!node) throw new Error("The workflow test requires Node.js");
  const gh = join(directory, "bin", "gh");
  writeFileSync(gh, `#!${node}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync("calls.jsonl", JSON.stringify(args) + "\\n");
if (args[0] !== "release") process.exit(90);
if (args[1] === "view") process.exit(fs.existsSync("release.json") ? 0 : 1);
if (args[1] !== "create") process.exit(91);
if (process.env.RELEASE_TEST_REFUSAL === "true") {
  console.error("Synthetic GitHub publication refusal");
  process.exit(43);
}
if (fs.existsSync("release.json")) process.exit(92);
fs.writeFileSync("release.json", JSON.stringify({
  tag: args[2],
  title: args[args.indexOf("--title") + 1],
  notes: fs.readFileSync(args[args.indexOf("--notes-file") + 1], "utf8"),
  verifyTag: args.includes("--verify-tag"),
}));
`);
  chmodSync(gh, 0o755);
  const run = (step: string) => Bun.spawnSync(["bash", "-c", workflowStepScript(step)], {
    cwd: directory,
    env: {
      PATH: `${join(directory, "bin")}:${dirname(node)}:/usr/bin:/bin`,
      HOME: join(directory, "home"),
      XDG_CONFIG_HOME: join(directory, "config"),
      LLV_STATE_DIR: join(directory, "state"),
      TMPDIR: join(directory, "tmp"),
      RUNNER_TEMP: join(directory, "tmp"),
      RELEASE_TAG: tag,
      RELEASE_TEST_REFUSAL: String(refusal),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    directory,
    run,
    notes: () => readFileSync(join(directory, "tmp", "release-notes.md"), "utf8"),
    calls: () => readFileSync(join(directory, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string[]),
  };
}

test("release notes select exactly the requested section and preserve its reference links", () => {
  const fixture = githubReleaseFixture([
    "# Changelog", "## [Unreleased]", "Future work", "## [1.2.30] — 2026-01-04", "Other version",
    "## [1.2.3] — 2026-01-03", "", "### Added", "- Feature ([#12]).", "",
    "## [1.2.2] — 2026-01-02", "Previous version", "", "[#12]: https://example.org/pull/12",
    "[#11]: https://example.org/pull/11", "",
  ].join("\r\n"));
  const result = fixture.run("Extract version changelog");
  expect(result.exitCode).toBe(0);
  expect(fixture.notes()).toBe("### Added\n- Feature ([#12]).\n\n[#12]: https://example.org/pull/12\n");
});

test("release notes support a final section and a prerelease version", () => {
  const fixture = githubReleaseFixture("## [1.2.3]\nStable\n\n## [1.2.3-rc.1]\n\n### Fixed\n- Preview fix.\n", "v1.2.3-rc.1");
  expect(fixture.run("Extract version changelog").exitCode).toBe(0);
  expect(fixture.notes()).toBe("### Fixed\n- Preview fix.\n");
});

for (const [name, changelog] of [
  ["missing", "## [Unreleased]\nFuture work\n## [1.2.30]\nOther version\n"],
  ["empty", "## [1.2.3]\n\n## [1.2.2]\nOld notes\n"],
  ["duplicate", "## [1.2.3]\nFirst\n## [1.2.3]\nSecond\n"],
]) {
  test(`release notes refuse ${name} version sections`, () => {
    const fixture = githubReleaseFixture(changelog);
    const result = fixture.run("Extract version changelog");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("CHANGELOG section");
    expect(existsSync(join(fixture.directory, "calls.jsonl"))).toBe(false);
  });
}

test("GitHub publication creates the tagged release once and skips it in a fresh process", () => {
  const fixture = githubReleaseFixture("## [1.2.3]\n\n### Fixed\n- A fix.\n");
  expect(fixture.run("Extract version changelog").exitCode).toBe(0);
  expect(fixture.run("Publish GitHub Release").exitCode).toBe(0);
  expect(JSON.parse(readFileSync(join(fixture.directory, "release.json"), "utf8"))).toEqual({
    tag: "v1.2.3", title: "Delegatus 1.2.3", notes: "### Fixed\n- A fix.\n", verifyTag: true,
  });
  const repeated = fixture.run("Publish GitHub Release");
  expect(repeated.exitCode).toBe(0);
  expect(repeated.stdout.toString()).toContain("already exists; skipping");
  expect(fixture.calls().map(args => args[1])).toEqual(["view", "create", "view"]);
});

test("GitHub publication failures remain visible in their own job", () => {
  const fixture = githubReleaseFixture("## [1.2.3]\nA fix.\n", "v1.2.3", true);
  expect(fixture.run("Extract version changelog").exitCode).toBe(0);
  const result = fixture.run("Publish GitHub Release");
  expect(result.exitCode).toBe(43);
  expect(result.stderr.toString()).toContain("Synthetic GitHub publication refusal");
  expect(existsSync(join(fixture.directory, "release.json"))).toBe(false);
});

test("the publishing script refuses an unmerged tag and accepts a main ancestor", () => {
  const root = mkdtempSync(join(tmpdir(), "publish-main-"));
  temporaryDirectories.push(root);
  const lane = join(root, "lane"), remote = join(root, "origin.git");
  mkdirSync(lane);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "no-config"), GIT_CONFIG_COUNT: "0",
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: ["noreply", "example.invalid"].join("@"), GIT_COMMITTER_EMAIL: ["noreply", "example.invalid"].join("@"),
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    RELEASE_TAG: "v1.2.0", GITHUB_OUTPUT: join(root, "output") };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: lane, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--bare", "--initial-branch=main", remote); git("init", "--initial-branch=release");
  writeFileSync(join(lane, "package.json"), JSON.stringify({ version: "1.1.0" }));
  git("add", "."); git("commit", "-m", "base");
  git("remote", "add", "origin", remote); git("push", "origin", "HEAD:refs/heads/main");
  writeFileSync(join(lane, "package.json"), JSON.stringify({ version: "1.2.0" }));
  git("add", "."); git("commit", "-m", "release");
  const release = git("rev-parse", "HEAD");
  git("tag", "-a", "v1.2.0", "-m", "Delegatus 1.2.0"); git("push", "origin", "refs/tags/v1.2.0");
  git("update-ref", "refs/remotes/origin/main", release);
  const run = () => spawnSync("bash", ["-c", workflowStepScript("Verify immutable release tag")], { cwd: lane, env, encoding: "utf8", timeout: 15_000 });
  const denied = run();
  expect(denied.status, denied.stderr).not.toBe(0);
  expect(denied.stderr).toContain("not on main; merge the reviewed release PR");
  expect(linesFrom(env.GITHUB_OUTPUT)).toEqual([]);
  git("commit", "--allow-empty", "-m", "main advances"); git("push", "origin", "HEAD:refs/heads/main");
  git("checkout", "--detach", release);
  const accepted = run();
  expect(accepted.status, accepted.stderr).toBe(0);
  expect(linesFrom(env.GITHUB_OUTPUT)).toEqual([`revision=${release}`]);
});
