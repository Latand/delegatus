import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { captureProcessIdentity, processIdentityMayRun, type ProcessIdentity } from "../src/lib/processIdentity";
import { procBackend } from "../src/lib/proc";
import { descendantPids } from "../src/lib/proc/memory";
import { signalFixtureIdentity } from "../src/lib/testing/fixtureProcess";
import { createPublicationFixtures } from "./publicationHook.fixture";

const root = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
const nativeTest = test.skipIf(process.platform !== "linux" || !["x64", "arm64"].includes(process.arch));
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const { fixture, commitFixtureInputs } = createPublicationFixtures(root, roots);

test("prepared checks are consumed once by a fresh native hook, with fresh privacy and no second admission", () => {
  const f = fixture();
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  const before = f.calls().length;
  const hook = f.run(false);
  expect(hook.status, hook.stderr).toBe(0);
  expect(f.calls().slice(before).map(call => call.args[0])).toEqual(["scripts/privacy-publication-gate.ts"]);
  expect(hook.stderr).not.toContain("CPU admission");
  expect(fs.existsSync(f.receipt)).toBeFalse();
  expect(f.run(false).status).not.toBe(0);
}, 60_000);

// A publisher's deadline or a test timeout stops the hook with a signal while
// its checks wait for CPU admission. The queued gate-slot shell and its
// admission helpers belong to the hook, and must end with it.
test.skipIf(process.platform !== "linux")("a preparation stopped while its checks wait for admission leaves no queued process and records nothing", async () => {
  const f = fixture();
  const slot = path.join(f.env.LLV_GATE_LOCK_DIR!, "llv-heavy-gate.slot1.lock");
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  // The pool's only slot stays busy, so the checks queue behind it.
  const holder = Bun.spawn(["/bin/bash", "-c", 'exec 9>"$1"; /usr/bin/flock 9; exec /usr/bin/sleep 300', "_", slot], { stdout: "ignore", stderr: "ignore" });
  const queued: ProcessIdentity[] = [];
  let hook: ReturnType<typeof Bun.spawn> | undefined;
  try {
    while (Bun.spawnSync(["/usr/bin/flock", "-n", slot, "/bin/true"]).exitCode === 0) await Bun.sleep(10);
    hook = Bun.spawn([process.execPath, "scripts/local-gate.ts", "pre-push", "--publication-prepare"],
      { cwd: f.dir, env: { ...f.env, LLV_GATE_SLOTS: "1" }, stdout: "ignore", stderr: "pipe" });
    const stderr = new Response(hook.stderr as ReadableStream).text();
    const argv = (pid: number) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; } };
    for (const deadline = Date.now() + 30_000; !queued.length; await Bun.sleep(50)) {
      const members = descendantPids(hook.pid, procBackend.ppidMap()).filter(pid => pid !== hook!.pid);
      if (members.some(pid => argv(pid).some(arg => arg.endsWith("cpu-admission.ts")) && argv(pid).includes("--wait"))) {
        queued.push(...members.map(pid => captureProcessIdentity(pid)));
      } else if (Date.now() > deadline || hook.exitCode !== null) throw new Error(`the checks never queued for admission: ${await stderr}`);
    }
    hook.kill("SIGTERM");
    await hook.exited;
    // The hook keeps its signal exit, and ends only once its queue is gone.
    expect(hook.signalCode).toBe("SIGTERM");
    expect(queued.filter(identity => processIdentityMayRun(identity)).map(identity => identity.pid)).toEqual([]);
    // The process holding the slot is not the hook's, and keeps running.
    expect({ exit: holder.exitCode, signal: holder.signalCode }).toEqual({ exit: null, signal: null });
    expect(fs.existsSync(f.receipt)).toBeFalse();
  } finally {
    for (const identity of queued) signalFixtureIdentity(identity, "SIGKILL");
    if (hook && hook.exitCode === null && !hook.signalCode) hook.kill("SIGKILL");
    await hook?.exited;
    holder.kill("SIGKILL");
    await holder.exited;
  }
}, 60_000);

test("prepared transport replays the selected incomplete test file warning", () => {
  const f = fixture();
  const testFile = f.writablePath("scripts/fixture.test.ts");
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.writeFileSync(testFile, "// selected test fixture\n");
  fs.writeFileSync(f.writablePath("scripts/test-warning-comparator.ts"),
    "// Comparator selected by this fixture's publication plan.\n");
  fs.appendFileSync(f.writablePath("record.ts"), `\nif (process.argv[2] === "scripts/test-warning-comparator.ts") console.error("touched-tests: warning: scripts/fixture.test.ts remained incomplete after the longer whole-file retry; any unjudged tests were omitted\\ntouched-tests: warning: 1 file still incomplete after whole-file retry");\n`);
  f.env.LLV_GATE_CANONICAL_COMPARATOR = "scripts/test-warning-comparator.ts";
  commitFixtureInputs(f);
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  const receipt = JSON.parse(fs.readFileSync(f.receipt, "utf8"));
  expect(receipt.incompleteTestFiles).toEqual(["scripts/fixture.test.ts"]);
  const hook = f.run(false);
  expect(hook.status, hook.stderr).toBe(0);
  expect(hook.stderr).toContain("touched-tests: warning: scripts/fixture.test.ts remained incomplete after the longer whole-file retry");
}, 60_000);

test("prepared checks reach native transport when the caller already has Git's exec path", () => {
  const f = fixture();
  const execPath = f.git("--exec-path").toString().trim();
  f.env.PATH = `${execPath}${path.delimiter}${f.env.PATH ?? ""}`;
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  const hook = f.run(false);
  expect(hook.status, hook.stderr).toBe(0);
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);

test("publication preparation certifies a prose-only tree with a dangling dependency root", () => {
  const f = fixture();
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  fs.mkdirSync(f.writablePath(".git/info"), { recursive: true });
  fs.writeFileSync(f.writablePath(".git/info/exclude"), "/node_modules\n");
  fs.symlinkSync("missing-dependencies", f.writablePath("node_modules"));
  fs.writeFileSync(f.writablePath("release.md"), "Publication fixture.\n");
  commitFixtureInputs(f);
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  expect(fs.existsSync(f.receipt)).toBeTrue();
  const transported = f.run(false);
  expect(transported.status, transported.stderr).toBe(0);
  expect(f.calls().map(call => call.args[0])).toEqual([
    "scripts/privacy-publication-gate.ts", "scripts/privacy-publication-gate.ts",
  ]);
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);

test.each(["during checks", "before transport", "during transport"])("another writer refreshing privacy known values %s retains checked work", when => {
  const f = fixture();
  const known = path.join(f.dir, ".git", "known-values.txt");
  f.env.LLV_PRIVACY_KNOWN_VALUES_FILE = known;
  fs.writeFileSync(known, "initial private phrase\n");
  const refresh = `require("node:fs").writeFileSync(${JSON.stringify(known)}, "another private phrase\\n");`;
  if (when !== "before transport") {
    const condition = when === "during checks" ? 'process.argv[2] === "tsc"'
      : 'process.argv[2] === "scripts/privacy-publication-gate.ts" && process.env.LLV_GATE_PUBLICATION_OBSERVED';
    fs.appendFileSync(path.join(f.dir, "record.ts"), `\nif (${condition}) require("node:child_process").execFileSync(${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(refresh)}]);\n`);
    commitFixtureInputs(f);
  }
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  if (when === "before transport") {
    const writer = spawnSync(process.execPath, ["-e", refresh], { env: f.env, encoding: "utf8" });
    expect(writer.status, writer.stderr).toBe(0);
  }
  const before = f.calls().length;
  const transported = f.run(false);
  expect(transported.status, transported.stderr).toBe(0);
  expect(fs.readFileSync(known, "utf8")).toBe("another private phrase\n");
  expect(f.calls().slice(before).map(call => call.args[0])).toEqual(["scripts/privacy-publication-gate.ts"]);
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);

test("a privacy-only refresh retains all reused heavy checks", () => {
  const f = fixture();
  f.env.LLV_PRIVACY_KNOWN_VALUES_FILE = path.join(f.dir, ".git", "known-values.txt");
  fs.writeFileSync(f.env.LLV_PRIVACY_KNOWN_VALUES_FILE, "initial private phrase\n");
  const refresh = 'require("node:fs").writeFileSync(process.env.LLV_PRIVACY_KNOWN_VALUES_FILE, "another private phrase\\n");';
  fs.appendFileSync(path.join(f.dir, "record.ts"), `\nif (process.argv[2] === "scripts/privacy-publication-gate.ts" && process.env.LLV_GATE_PUBLICATION_ID === "warm-refresh") require("node:child_process").execFileSync(process.env.HOOK_BUN!, ["-e", ${JSON.stringify(refresh)}]);\n`);
  commitFixtureInputs(f);
  const first = f.run(true);
  expect(first.status, first.stderr).toBe(0);
  expect(f.calls().some(call => call.args[0] === "tsc")).toBeTrue();
  expect(f.run(false).status).toBe(0);
  f.env.LLV_GATE_PUBLICATION_ID = "warm-refresh";
  const before = f.calls().length;
  const warm = f.run(true);
  expect(warm.status, warm.stderr).toBe(0);
  for (const step of ["types", "eslint", "touched tests"]) expect(warm.stderr).toContain(`${step}: reused pass`);
  expect(f.calls().slice(before).map(call => call.args[0])).toEqual(["scripts/privacy-publication-gate.ts"]);
  expect(fs.readFileSync(f.env.LLV_PRIVACY_KNOWN_VALUES_FILE, "utf8")).toBe("another private phrase\n");
  expect(f.run(false).status).toBe(0);
}, 60_000);

test.each(["head", "tree", "base", "dependencies", "toolchain", "git config", "working inputs"])("a real %s change during checks names its component and refuses", component => {
  const f = fixture();
  const dependency = path.join(f.dir, "node_modules", "fixture", "index.js");
  fs.mkdirSync(path.dirname(dependency), { recursive: true });
  fs.writeFileSync(dependency, "export const value = 1;\n");
  fs.mkdirSync(path.join(f.dir, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(f.dir, ".git", "info", "exclude"), "node_modules/\ngenerated.d.ts\n");
  const generated = path.join(f.dir, "generated.d.ts");
  fs.writeFileSync(generated, "declare const value: 1;\n");
  const tool = path.join(f.dir, ".git", "toolchain", "bunx");
  if (component === "toolchain") {
    fs.mkdirSync(path.dirname(tool));
    fs.copyFileSync(path.join(f.dir, "shims", "bunx"), tool);
    fs.chmodSync(tool, 0o755);
    f.env.PATH = `${path.dirname(tool)}${path.delimiter}${f.env.PATH}`;
  }
  const identity = Object.fromEntries(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"].map(name => [name, f.env[name]]));
  const git = (args: string[]) => `require("node:child_process").execFileSync("git", ${JSON.stringify(args)}, {cwd:${JSON.stringify(f.dir)},env:{...process.env,...${JSON.stringify(identity)}},stdio:"pipe"});`;
  const mutation = component === "head" ? git(["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "moved head"])
    : component === "base" ? git(["update-ref", "refs/remotes/origin/main", "HEAD"])
    : component === "git config" ? git(["config", "delegatus.checks", "changed"])
    : component === "tree" ? `require("node:fs").writeFileSync(${JSON.stringify(path.join(f.dir, "example.ts"))}, "export const value = 3;\\n");`
      + git(["-c", "core.hooksPath=/dev/null", "add", "example.ts"]) + git(["-c", "core.hooksPath=/dev/null", "commit", "-m", "changed tree"])
    : component === "dependencies" ? `if ((await import(${JSON.stringify(dependency)})).value !== 1) throw new Error("dependency control failed"); require("node:fs").writeFileSync(${JSON.stringify(dependency)}, "export const value = 2;\\n");`
    : `require("node:fs").appendFileSync(${JSON.stringify(component === "toolchain" ? tool : generated)}, ${JSON.stringify(component === "toolchain" ? "# changed tool\n" : "// changed input\n")});`;
  fs.appendFileSync(path.join(f.dir, "record.ts"), `\nif (process.argv[2] === "tsc") { ${mutation} }\n`);
  commitFixtureInputs(f);
  const refused = f.run(true);
  expect(refused.status, refused.stderr).not.toBe(0);
  expect(refused.stderr).toContain("publication inputs changed during checks");
  const changed = /changed components: ([^\n;]+)/.exec(refused.stderr)?.[1]?.split(", ");
  expect(changed, refused.stderr).toContain(component);
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);

test.each(["unrelated", "newly private", "missing"])("fresh transport privacy checks use the %s known-values refresh", change => {
  const f = fixture();
  const known = path.join(f.dir, ".git", "known-values.txt");
  fs.writeFileSync(known, "initial private phrase\n");
  Object.assign(f.env, { LLV_PRIVACY_KNOWN_VALUES_FILE: known, HOOK_PRIVACY: path.join(root, "scripts/privacy-publication-gate.ts") });
  fs.copyFileSync(path.join(root, "scripts/privacy-known-value-fingerprints.json"), path.join(f.dir, "scripts/privacy-known-value-fingerprints.json"));
  const shim = path.join(f.dir, "shims", "bun");
  fs.writeFileSync(shim, fs.readFileSync(shim, "utf8").replace("#!/bin/bash\n", '#!/bin/bash\nif [[ "$1" == scripts/privacy-publication-gate.ts ]]; then shift; exec "$HOOK_BUN" "$HOOK_PRIVACY" "$@"; fi\n'));
  fs.writeFileSync(path.join(f.dir, "release.md"), "A retained publication sample phrase.\n");
  commitFixtureInputs(f);
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  if (change === "missing") fs.unlinkSync(known);
  else fs.writeFileSync(known, change === "newly private" ? "A retained publication sample phrase.\n" : "another private phrase\n");
  const before = f.calls().length;
  const transported = f.run(false);
  expect(transported.stderr).toContain("pre-push: privacy");
  if (change === "unrelated") expect(transported.status, transported.stderr).toBe(0);
  else {
    expect(transported.status, transported.stderr).not.toBe(0);
    expect(transported.stderr).toContain(change === "newly private" ? "known_value" : "configuration_error");
  }
  expect(f.calls()).toHaveLength(before);
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);

test("a value added after preparation refuses the native push before it sends objects", () => {
  const f = fixture();
  const remote = path.join(f.dir, ".git", "remote.git");
  f.git("init", "--bare", remote);
  const known = path.join(f.dir, ".git", "known-values.txt");
  fs.writeFileSync(known, "initial synthetic fixture value\n");
  Object.assign(f.env, {
    LLV_PRIVACY_KNOWN_VALUES_FILE: known,
    HOOK_PRIVACY: path.join(root, "scripts/privacy-publication-gate.ts"),
  });
  fs.appendFileSync(path.join(f.dir, "record.ts"), `\nif (process.argv[2] === "scripts/privacy-publication-gate.ts") {
    require("node:child_process").execFileSync(process.execPath, [process.env.HOOK_PRIVACY, ...process.argv.slice(3)], { stdio: "inherit" });
  }\n`);
  const publishedText = "A synthetic phrase for the publication fixture.";
  fs.writeFileSync(path.join(f.dir, "release.md"), publishedText + "\n");
  commitFixtureInputs(f);
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  expect(f.calls().filter(call => call.args[0] === "scripts/privacy-publication-gate.ts")).toHaveLength(1);
  fs.appendFileSync(known, publishedText + "\n");

  const transported = spawnSync("git", ["push", remote, `${f.head}:refs/heads/main`], {
    cwd: f.dir, env: f.env, encoding: "utf8", timeout: 45_000,
  });
  expect(transported.status, transported.stderr).toBe(1);
  expect(transported.stderr).toContain("PRIVACY GATE: FAIL");
  expect(transported.stderr).toContain("known_value");
  expect(f.calls().filter(call => call.args[0] === "scripts/privacy-publication-gate.ts")).toHaveLength(2);
  expect(fs.existsSync(f.receipt)).toBeFalse();
  expect(f.git("--git-dir", remote, "for-each-ref").toString()).toBe("");
  const received = spawnSync("git", ["--git-dir", remote, "cat-file", "-e", f.head], { env: f.env });
  expect(received.status).toBe(1);
}, 60_000);

nativeTest.each(["leaf", "ancestor"])("fresh transport refuses a known-values %s symlink", kind => {
  const f = fixture();
  const privacyDirectory = path.join(f.dir, ".git", "privacy-inputs");
  const known = path.join(privacyDirectory, "known-values.txt");
  const replacementDirectory = path.join(f.dir, ".git", "replacement-privacy-inputs");
  const replacement = path.join(replacementDirectory, "known-values.txt");
  const content = "initial private phrase\n";
  fs.mkdirSync(privacyDirectory, { recursive: true });
  fs.writeFileSync(known, content);
  Object.assign(f.env, { LLV_PRIVACY_KNOWN_VALUES_FILE: known, HOOK_PRIVACY: path.join(root, "scripts/privacy-publication-gate.ts") });
  fs.copyFileSync(path.join(root, "scripts/privacy-known-value-fingerprints.json"), path.join(f.dir, "scripts/privacy-known-value-fingerprints.json"));
  const shim = path.join(f.dir, "shims", "bun");
  fs.writeFileSync(shim, fs.readFileSync(shim, "utf8").replace("#!/bin/bash\n", '#!/bin/bash\nif [[ "$1" == scripts/privacy-publication-gate.ts ]]; then shift; exec "$HOOK_BUN" "$HOOK_PRIVACY" "$@"; fi\n'));
  fs.writeFileSync(path.join(f.dir, "release.md"), "A retained publication sample phrase.\n");
  commitFixtureInputs(f);
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);

  fs.mkdirSync(replacementDirectory, { recursive: true });
  fs.writeFileSync(replacement, content);
  if (kind === "leaf") {
    fs.unlinkSync(known);
    fs.symlinkSync(replacement, known);
  } else {
    fs.renameSync(privacyDirectory, `${privacyDirectory}-original`);
    fs.symlinkSync(replacementDirectory, privacyDirectory, "dir");
  }

  const before = f.calls().length;
  const transported = f.run(false);
  expect(transported.status, transported.stderr).not.toBe(0);
  expect(transported.stderr).toContain("publication privacy inputs cannot be certified");
  expect(f.calls()).toHaveLength(before);
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);

test("a known-values change inside the fresh privacy scan refuses with its component", () => {
  const f = fixture();
  f.env.LLV_PRIVACY_KNOWN_VALUES_FILE = path.join(f.dir, ".git", "known-values.txt");
  fs.writeFileSync(f.env.LLV_PRIVACY_KNOWN_VALUES_FILE, "initial private phrase\n");
  fs.appendFileSync(path.join(f.dir, "record.ts"), '\nif (process.argv[2] === "scripts/privacy-publication-gate.ts" && process.env.LLV_GATE_PUBLICATION_OBSERVED) require("node:fs").writeFileSync(process.env.LLV_PRIVACY_KNOWN_VALUES_FILE!, "another private phrase\\n");\n');
  commitFixtureInputs(f);
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  const transported = f.run(false);
  expect(transported.status, transported.stderr).not.toBe(0);
  expect(transported.stderr).toContain("publication inputs changed during privacy checks; changed components: privacy files (LLV_PRIVACY_KNOWN_VALUES_FILE)");
  expect(fs.existsSync(f.receipt)).toBeFalse();
}, 60_000);
