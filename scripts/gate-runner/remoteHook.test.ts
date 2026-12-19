// A pre-push hook never consults the SSH runner's client, reachable or not, so
// none of its checks can fall back here silently from there. Without a
// "dgRun" setting every check runs here; with one, "types" goes to the test
// machine through dg-run (scripts/local-gate.runner.test.ts).
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { effectiveTestRunnerCap } from "../gate-test-slots";
import { git, makeHarness, testFile, type Harness } from "./harness.fixture";

// Each case runs a whole pre-push hook, which starts its own test runner. Inside
// a publication hook this file holds the only runner slot reserved for it, so
// the cases run in direct file checks and nightly CI, like other process
// fixtures that need an additional runner.
const canRunHook = process.platform === "linux" && effectiveTestRunnerCap(process.env) > 0;
const E2E_TIMEOUT = 240_000;
const harnesses: Harness[] = [];
afterEach(() => { for (const h of harnesses.splice(0)) h.cleanup(); });
function harness(): Harness { const h = makeHarness(); harnesses.push(h); return h; }
const remoteRuns = (h: Harness) => h.calls().filter(call => call.command.includes("serve.ts run"));

for (const argv of [
  ["bun", "scripts/local-gate.ts", "pre-push"],
  ["bash", ".githooks/pre-push"],
  ["./.githooks/pre-push"],
]) for (const reachable of [true, false]) test.if(canRunHook)(`a pre-push hook keeps its checks off the SSH runner ${reachable ? "it can reach" : "it cannot reach"}: ${argv.join(" ")}`, () => {
  const h = harness();
  if (!reachable) h.settings({ failProbe: true });
  const file = testFile(h, "parent.test.ts", `test("one", () => expect(1).toBe(1));`);
  fs.writeFileSync(path.join(h.fixture, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "bundler", paths: { "@/*": ["./src/*"] }, skipLibCheck: true, types: ["bun"], noEmit: true },
    include: [file],
  }));
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "privacy parent fixture");
  const base = git(h.fixture, "rev-parse", "HEAD");
  git(h.fixture, "update-ref", "refs/remotes/origin/main", base);
  git(h.root, "--git-dir", h.mirror, "update-ref", "refs/heads/main", base);
  git(h.fixture, "remote", "set-url", "origin", h.mirror);
  fs.appendFileSync(path.join(h.fixture, file), "\n// Changed input.\n");
  const result = h.run(argv);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).not.toMatch(/^gate-runner: /m);
  // The hook reports each step's output on its standard error.
  expect(result.stderr).toContain("PRIVACY GATE: PASS");
  expect(result.stderr).toContain("pre-push: types: passed");
  expect(result.stderr).toContain("pre-push: touched tests: passed");
  expect(result.stderr).toContain("pre-push: eslint: passed");
  expect(remoteRuns(h)).toHaveLength(0);
}, E2E_TIMEOUT);
