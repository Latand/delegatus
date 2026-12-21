// ship() and privacy(): the scan reads what was captured, never the live
// checkout or export (T27). No runner is contacted.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { reviewExport } from "../review-export";
import { privacy, ship, type Tree } from "./client";
import { git, makeHarness, privateValue, type Harness } from "./harness.fixture";
import { publicationOwnerEnvironment } from "../privacy-publication-owner";

const linux = process.platform === "linux";
/** Each scan runs the tree's own privacy gate several times; slow under load. */
const TIMEOUT = 240_000;
const harnesses: Harness[] = [];
afterEach(() => { for (const h of harnesses.splice(0)) h.cleanup(); });
function harness(): Harness { const h = makeHarness(); harnesses.push(h); return h; }

test.if(linux)("the same shipment is rescanned when the trusted owner changes", async () => {
  const h = harness();
  const name = `Fixture ${Bun.hash("shipment owner").toString(16)}`;
  const address = ["4242+fixture-shipment", "users.noreply.github.com"].join("@");
  git(h.fixture, "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "--author", `${name} <${address}>`, "-m", "fixture ownership");
  const checkout: Tree = { kind: "git", root: h.fixture };
  const scratch = path.join(h.root, "shipment");
  fs.mkdirSync(scratch);
  const captured = ship(checkout, scratch, h.base);
  const env = h.env({ LLV_PRIVACY_KNOWN_VALUES: name, LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain" });
  const scan = (ownerName: string) => privacy(checkout, captured, { ...env, ...publicationOwnerEnvironment({ name: ownerName, address }) });
  expect(await scan(name)).toEqual({ ok: true });
  expect(await scan("Fixture Replacement Owner")).toEqual({
    ok: false, line: `merge_boundary: ${captured.head!.slice(0, 12)} author identity contains known_value (value withheld)`,
  });
  expect(await scan(name)).toEqual({ ok: true });
}, TIMEOUT);

// docs/design/remote-gate-runner.md §8.15: a routed publication step scans the
// lane's commits before it sends anything.
test.if(linux)("a routed step takes owner evidence from its launcher and never from the checkout's dotenv", () => {
  const h = harness();
  const name = `Fixture ${Bun.hash("routed owner").toString(16)}`;
  const address = ["4242+fixture-routed", "users.noreply.github.com"].join("@");
  git(h.fixture, "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "--author", `${name} <${address}>`, "-m", "fixture ownership");
  const binding = publicationOwnerEnvironment({ name, address }).LLV_REPOSITORY_PUBLICATION_IDENTITY!;
  fs.writeFileSync(path.join(h.fixture, ".env"), `LLV_REPOSITORY_PUBLICATION_IDENTITY='${binding}'\n`);
  const sent = path.join(h.root, "dg-run.log"), dgRun = path.join(h.root, "dg-run"), report = path.join(h.root, "report.json");
  fs.writeFileSync(sent, "");
  fs.writeFileSync(dgRun, `#!/bin/bash\necho "$*" >> ${JSON.stringify(sent)}\nexit 125\n`, { mode: 0o755 });
  const step = (options: string[], owner?: string) => {
    const result = spawnSync(process.execPath, [...options, path.join(h.fixture, "scripts", "dg-run-step.ts"),
      "--dg-run", dgRun, "--project", "fixture", "--pauses", "0", "--report", report, "--", "true"], {
      cwd: h.fixture, encoding: "utf8", env: h.env({ BUN_OPTIONS: undefined, LLV_GATE_STATE_DIR: undefined, LLV_REPOSITORY_PUBLICATION_IDENTITY: owner,
        LLV_PRIVACY_KNOWN_VALUES: name, LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain" }),
    });
    return { code: result.status, output: result.stdout + result.stderr, receipt: JSON.parse(fs.readFileSync(report, "utf8")) as { privacy?: string } };
  };
  for (const refused of [step([]), step([], binding), step(["--no-env-file"])]) {
    expect(refused.code, refused.output).toBe(1);
    expect(refused.receipt.privacy).toContain("author identity contains known_value");
  }
  expect(fs.readFileSync(sent, "utf8")).toBe("");
  // The refusals above are cached for no owner; the launcher's pair is scanned anew.
  const launched = step(["--no-env-file"], binding);
  expect(launched.receipt.privacy, launched.output).toBeUndefined();
  expect(fs.readFileSync(sent, "utf8")).toContain("--tracked-only --list");
}, TIMEOUT);

// T27
test.if(linux)("an edit after capture neither hides a private value from the scan nor seeds a cached pass, in a checkout and in an export", async () => {
  const h = harness();
  const known = path.join(h.root, "known-values.txt");
  const value = privateValue();
  fs.writeFileSync(known, `${value}\n`);
  const env = h.env({ LLV_PRIVACY_KNOWN_VALUES_FILE: known });
  let scratches = 0;
  const scratch = () => { const dir = path.join(h.root, `ship-${scratches++}`); fs.mkdirSync(dir); return dir; };

  const checkout: Tree = { kind: "git", root: h.fixture };
  const leak = path.join(h.fixture, "leak.txt");
  fs.writeFileSync(leak, `text with ${value} inside\n`);
  const captured = ship(checkout, scratch(), h.base);
  fs.rmSync(leak);
  expect(await privacy(checkout, captured, env)).toMatchObject({ ok: false });
  // The same private tree captured again is scanned again and refused.
  fs.writeFileSync(leak, `text with ${value} inside\n`);
  const again = ship(checkout, scratch(), h.base);
  expect(again.tree).toBe(captured.tree);
  expect(await privacy(checkout, again, env)).toMatchObject({ ok: false });
  fs.rmSync(leak);
  expect(await privacy(checkout, ship(checkout, scratch(), h.base), env)).toEqual({ ok: true });

  fs.mkdirSync(path.join(h.root, "exports-dir"));
  const exported = reviewExport(h.fixture, h.head, path.join(h.root, "exports-dir"));
  const exportTree: Tree = { kind: "export", root: exported.directory, record: JSON.parse(fs.readFileSync(path.join(path.dirname(exported.directory), "export.json"), "utf8")) };
  const readme = path.join(exported.directory, "README.md");
  const original = fs.readFileSync(readme, "utf8");
  fs.appendFileSync(readme, `\nnote ${value}\n`);
  const exportCapture = ship(exportTree, scratch(), h.base);
  fs.writeFileSync(readme, original);
  expect(await privacy(exportTree, exportCapture, env)).toMatchObject({ ok: false });
  fs.appendFileSync(readme, `\nnote ${value}\n`);
  const exportAgain = ship(exportTree, scratch(), h.base);
  expect(exportAgain.tree).toBe(exportCapture.tree);
  expect(await privacy(exportTree, exportAgain, env)).toMatchObject({ ok: false });
}, TIMEOUT);

// T30
test.if(linux)("a scan that runs out of time is no refusal and leaves no cached answer, and the same capture is scanned again", async () => {
  const h = harness();
  // The captured tree's own gate is the one that runs, so a gate that holds
  // makes a slow scan. It records its pid and holds while the hold file
  // exists, both in the first ancestor of its directory that has the record,
  // so the tree carries no absolute path.
  const gate = path.join(h.fixture, "scripts", "privacy-publication-gate.ts");
  const original = fs.readFileSync(gate, "utf8");
  const pids = path.join(h.root, "slow-gate.pids"), hold = path.join(h.root, "slow-gate.hold");
  fs.writeFileSync(pids, "");
  fs.writeFileSync(hold, "");
  fs.writeFileSync(gate, `import { appendFileSync as recordPid, existsSync as hasRecord } from "node:fs";
import { dirname as parentOf, join as joinPath } from "node:path";
for (let dir = process.cwd(); dir !== parentOf(dir); dir = parentOf(dir)) if (hasRecord(joinPath(dir, "slow-gate.pids"))) {
  recordPid(joinPath(dir, "slow-gate.pids"), \`\${process.pid}\\n\`);
  // A guard only: the test releases the hold before the second scan.
  const until = Date.now() + 120_000;
  while (hasRecord(joinPath(dir, "slow-gate.hold")) && Date.now() < until) await Bun.sleep(20);
  break;
}
${original}`);
  const checkout: Tree = { kind: "git", root: h.fixture };
  let scratches = 0;
  const scratch = () => { const dir = path.join(h.root, `ship-${scratches++}`); fs.mkdirSync(dir); return dir; };
  const captured = ship(checkout, scratch(), h.base);
  expect(await privacy(checkout, captured, h.env({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "10000" }))).toEqual({ ok: false, line: "it did not finish within 10 s (LLV_GATE_RUNNER_SCAN_TIMEOUT_MS)", unfinished: true });
  // The gate was stopped at its bound, never waited out: it started, it is
  // still held, and its process is gone.
  const started = fs.readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number);
  expect(started).toHaveLength(1);
  expect(fs.existsSync(hold)).toBeTrue();
  expect(() => process.kill(started[0]!, 0)).toThrow();
  const cache = path.join(h.cache, "privacy-cache.json");
  const cached = () => fs.existsSync(cache) ? Object.keys(JSON.parse(fs.readFileSync(cache, "utf8"))) : [];
  expect(cached()).toEqual([]);
  // Released, the same capture is scanned again in full.
  fs.rmSync(hold);
  expect(await privacy(checkout, captured, h.env())).toEqual({ ok: true });
  expect(cached()).toHaveLength(1);
}, TIMEOUT);

test.if(linux)("the shipment is scanned with the installed gate's admission support", async () => {
  const h = harness();
  const scratch = path.join(h.root, "shipment");
  fs.mkdirSync(scratch);
  const checkout: Tree = { kind: "git", root: h.fixture };
  const captured = ship(checkout, scratch, h.base);
  const directory = path.join(h.root, "admission");
  const env = h.env({ LLV_GATE_LOCK_DIR: directory });
  delete env.CI;
  fs.writeFileSync(directory, "");
  const cache = path.join(h.cache, "privacy-cache.json");
  if (fs.existsSync(path.resolve(import.meta.dir, "../privacy-publication-slot.ts"))) {
    expect(await privacy(checkout, captured, env)).toMatchObject({ ok: false, unfinished: true });
    expect(fs.existsSync(cache)).toBe(false);
    fs.rmSync(directory);
  }
  expect(await privacy(checkout, captured, env)).toEqual({ ok: true });
  expect(Object.values(JSON.parse(fs.readFileSync(cache, "utf8")))).toMatchObject([{ ok: true }]);
}, TIMEOUT);

test.if(linux)("the packaged runner scans without a slot helper and stops on a helper load error", async () => {
  const h = harness();
  const checkout: Tree = { kind: "git", root: h.fixture };
  const capture = (name: string) => {
    const scratch = path.join(h.root, name);
    fs.mkdirSync(scratch);
    return ship(checkout, scratch, h.base);
  };
  const clean = capture("clean");
  const known = path.join(h.root, "known-values.txt");
  const value = `fixture-${Bun.hash("packaged runner").toString(16)}`;
  fs.writeFileSync(known, value + "\n");
  fs.writeFileSync(path.join(h.fixture, "sample.txt"), value + "\n");
  const privateShipment = capture("private-shipment");
  const env = h.env({ LLV_PRIVACY_KNOWN_VALUES_FILE: known });
  delete env.CI;

  const helper = path.join(h.fixture, "scripts/privacy-publication-slot.ts");
  const buildClient = async (directory: string) => {
    const outdir = path.join(h.root, directory);
    const build = await Bun.build({
      entrypoints: [path.join(h.fixture, "scripts/gate-runner/client.ts")],
      target: "bun", format: "esm", naming: "client.ts", outdir,
    });
    if (!build.success) throw new AggregateError(build.logs, "Could not bundle the fixture runner");
    return await import(path.join(outdir, "client.ts")) as typeof import("./client");
  };
  fs.rmSync(helper, { force: true });
  const withoutHelper = await buildClient("without-helper");
  fs.writeFileSync(helper, 'module.exports = { acquirePrivacyPublicationSlot() {} };\nthrow new Error("helper initialization failed");\n');
  const broken = await buildClient("broken-helper");
  fs.rmSync(helper);

  expect(await broken.privacy(checkout, clean, env)).toEqual({ ok: false, line: "privacy publication slot unavailable", unfinished: true });
  expect(fs.existsSync(path.join(h.cache, "privacy-cache.json"))).toBe(false);
  expect(await withoutHelper.privacy(checkout, clean, env)).toEqual({ ok: true });
  expect(await withoutHelper.privacy(checkout, privateShipment, env)).toEqual({ ok: false, line: expect.any(String) });
}, TIMEOUT);
