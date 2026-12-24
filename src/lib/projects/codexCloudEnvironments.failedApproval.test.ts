import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { approvals, binding, bunRoot, declarationTestContext, environmentId, repository, script, type Fixture } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, unavailable, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
import { setCodexCloudEnvironmentId } from "./settings";

const { fixture, restart, cleanup } = declarationTestContext();
afterEach(cleanup);

const rootScript = deriveRepositorySetup(bunRoot).installScript;
const leftOut = "Additional setup left out after its approval failed: ";
type Options = NonNullable<Parameters<typeof fixture>[0]>;
/** An environment made ready on the root setup alone, adopted or created here.
 * Both `options` and `files` stay live, for this process and a restarted one. */
async function readyOnRoot(create = false) {
  const files: RepositorySetupFiles = { ...bunRoot }, options: Options = { create, setupFiles: files };
  const f = fixture(options);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  const before = approvals(f);
  return { f, files, options, started: () => approvals(f) - before };
}
const toRetry = (f: Fixture) => f.advance(binding(f).retryAt - f.input.now());

for (const create of [false, true]) for (const [name, extra, step] of [
  ["a nested lockfile", { "web/bun.lock": "" }, "bun install --frozen-lockfile (web)"],
  ["a Python version", { ".python-version": "3.14\n" }, "Python 3.14 on the system PATH"],
] as const) test(`${create ? "created" : "adopted"}: ${name} whose approval fails leaves the ready environment ready`, async () => {
  const { f, files, options, started } = await readyOnRoot(create);
  Object.assign(files, extra); options.failedApprovals = 99;
  for (let call = 0; call < 5; call++) {
    expect(await f.prepare(), `call ${call + 1}`).toMatchObject({ state: "ready", environmentId });
    expect(binding(f)).toMatchObject({ state: "ready", code: null, reason: leftOut + step });
    expect(started()).toBe(1); toRetry(f);
  }
  // The failure is a saved fact: neither a new process nor a renewed sign-in repeats the approval.
  expect(await restart(f)).toMatchObject({ state: "ready", environmentId });
  fs.writeFileSync(path.join(f.input.account.home, "auth.json"), "{}");
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(started()).toBe(1); expect(script(f)).toBe(rootScript);
});

test("a changed script gets a new approval, and one that succeeds clears the report", async () => {
  const { f, files, options, started } = await readyOnRoot();
  files["web/bun.lock"] = ""; options.failedApprovals = 2;
  await f.prepare(); expect(started()).toBe(1);
  // Another declaration makes another script; it fails as well.
  files[".python-version"] = "3.14\n";
  for (let visit = 0; visit < 2; visit++) expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(started()).toBe(2); expect(binding(f).reason).toContain("Python 3.14"); expect(binding(f).reason).toContain("(web)");
  // Withdrawn, there is nothing to report; declared again, it is due again.
  delete files[".python-version"]; delete files["web/bun.lock"];
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(binding(f).reason).toBeNull(); expect(started()).toBe(2);
  files["web/bun.lock"] = "";
  for (let visit = 0; visit < 2; visit++) expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(started()).toBe(3); expect(binding(f).reason).toBeNull();
  expect(script(f)).toBe(deriveRepositorySetup(files).installScript);
});

test("a step that fails beside one already in place keeps the version with that one", async () => {
  const { f, files, options, started } = await readyOnRoot();
  files[".python-version"] = "3.14\n";
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  const withPython = script(f); expect(withPython).toContain("python install 3.14");
  files["web/bun.lock"] = ""; options.failedApprovals = 99;
  for (let visit = 0; visit < 2; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(binding(f).reason).toBe(`${leftOut}bun install --frozen-lockfile (web)`);
    expect(started()).toBe(2); expect(script(f)).toBe(withPython);
  }
});

test("a listing that alternates after a failed approval starts no other", async () => {
  const { f, options, started } = await readyOnRoot();
  const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state); options.failedApprovals = 99;
  for (const listing of ["ok", "fails", "ok", "truncated", "ok"] as const) {
    state.listing = listing;
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(started()).toBe(1); expect(script(f)).toBe(rootScript);
    expect(binding(f).reason).toContain(listing === "ok" ? `${leftOut}bun install --frozen-lockfile (web)` : "Lockfiles in subdirectories could not be read");
  }
});

test("a readable change gets one approval while the listing is never whole", async () => {
  const { f, files, options, started } = await readyOnRoot();
  // What the reader reports for a repository whose recursive listing is always truncated.
  Object.assign(files, { [unavailable.nested]: "", ".python-version": "3.14\n" }); options.failedApprovals = 1;
  for (let visit = 0; visit < 2; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(started()).toBe(1); expect(binding(f).reason).toContain(`${leftOut}Python 3.14 on the system PATH`);
  }
  files[".python-version"] = "3.12\n";
  for (let visit = 0; visit < 2; visit++) expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(started()).toBe(2); expect(script(f)).toContain("python install 3.12");
  expect(binding(f).reason).toStartWith("Skipped setup: Lockfiles in subdirectories could not be read");
});

test("only the kind that could not be read is held back beside a remembered failure", async () => {
  const { f, files, options, started } = await readyOnRoot();
  Object.assign(files, { "web/bun.lock": "", ".python-version": "3.14\n" }); options.failedApprovals = 1;
  expect(await f.prepare()).toMatchObject({ state: "ready" }); expect(started()).toBe(1);
  // The lockfile drops out of sight and nothing else changed: the failure stands and keeps its name.
  delete files["web/bun.lock"]; files[unavailable.nested] = "";
  expect(await f.prepare()).toMatchObject({ state: "ready" }); expect(started()).toBe(1);
  expect(binding(f).reason).toContain("Python 3.14 on the system PATH; bun install --frozen-lockfile (web)");
  files[".python-version"] = "3.12\n";
  expect(await f.prepare()).toMatchObject({ state: "ready" }); expect(started()).toBe(2);
  expect(script(f)).toBe(deriveRepositorySetup({ ...bunRoot, ".python-version": "3.12\n" }).installScript);
});

test("a failed approval that removes or replaces a step says the older setup stays", async () => {
  const older = "Older setup stays in place after the approval of its replacement failed: bun install --frozen-lockfile (web)";
  const { f, files, options, started } = await readyOnRoot();
  files["web/bun.lock"] = ""; expect(await f.prepare()).toMatchObject({ state: "ready" });
  const withWeb = script(f); expect(started()).toBe(1);
  delete files["web/bun.lock"]; options.failedApprovals = 99;
  for (let visit = 0; visit < 2; visit++) {
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(binding(f)).toMatchObject({ state: "ready", code: null, reason: older });
    expect(started()).toBe(2); expect(script(f)).toBe(withWeb);
  }
  files[".python-version"] = "3.14\n";
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(started()).toBe(3);
  expect(binding(f).reason).toBe(`${leftOut}Python 3.14 on the system PATH; ${older}`);
});

test("a report on many long steps fits its saved field", async () => {
  const lockfiles = (letter: string) => Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`${letter.repeat(60)}${index}/${letter.repeat(60)}/bun.lock`, ""]));
  const { f, files, options, started } = await readyOnRoot();
  Object.assign(files, lockfiles("a")); expect(await f.prepare()).toMatchObject({ state: "ready" });
  for (const file of Object.keys(lockfiles("a"))) delete files[file];
  Object.assign(files, lockfiles("b"), { ".python-version": "3.x\n", "rust-toolchain": "beta\n", ".delegatus/apt-packages": "Not A Package\n" }); options.failedApprovals = 99;
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(started()).toBe(2);
  for (const part of [leftOut, "Older setup stays in place", "Skipped setup: "]) expect(binding(f).reason).toContain(part);
});

test("selecting the environment and clearing the selection makes the failed approval due again", async () => {
  const { f, files, options, started } = await readyOnRoot();
  files["web/bun.lock"] = ""; options.failedApprovals = 1;
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  setCodexCloudEnvironmentId(f.input.project, environmentId);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(binding(f).reason).toStartWith("Recommended setup missing from the selected environment: "); expect(started()).toBe(1);
  setCodexCloudEnvironmentId(f.input.project, "");
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(started()).toBe(2); expect(script(f)).toBe(deriveRepositorySetup(files).installScript); expect(binding(f).reason).toBeNull();
});
