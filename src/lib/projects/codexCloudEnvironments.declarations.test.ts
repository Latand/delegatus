import { afterEach, expect, test } from "bun:test";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";
import { deriveRepositorySetup, readRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
import { readCloudEnvironmentBindings } from "./codexCloudEnvironments";
import { setCodexCloudEnvironmentId } from "./settings";

const { fixture, restart, cleanup } = cloudEnvironmentTestContext();
afterEach(cleanup);

const environmentId = "asenvcfg_account-a";
const bunRoot: RepositorySetupFiles = { ".bun-version": "1.4.0", "bun.lock": "" };
const nodeRoot: RepositorySetupFiles = { ".node-version": "22.16.0", "package-lock.json": "" };
type Fixture = ReturnType<typeof fixture>;
const approvals = (f: Fixture) => f.backend.calls.filter(call => call.path.endsWith("/approve/begin")).length;
const writes = (f: Fixture) => f.backend.calls.filter(call => ["POST", "PATCH"].includes(call.method)).length;
const script = (f: Fixture) => String(f.backend.configs.get(environmentId)!.install_script);
const binding = (f: Fixture) => readCloudEnvironmentBindings(f.input.project).bindings.find(row => row.kind === "automatic")!;
/** Reach readiness on the root setup alone, before the repository's other declarations are read. */
async function readyOn(root: RepositorySetupFiles, selected: boolean) {
  const f = fixture({ setupFiles: root });
  if (selected) expect(setCodexCloudEnvironmentId(f.input.project, environmentId)).toBe(true);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  return f;
}
const declare = (f: Fixture, files: RepositorySetupFiles) => { f.backend.dependencies.repositorySetup = async (_repository, _ref, guard) => { guard(); return files; }; };

const nine = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`app${index}/bun.lock`, ""]));
const unusable: [string, RepositorySetupFiles, RepositorySetupFiles, string][] = [
  ["a nested pnpm lockfile without a root pin", bunRoot, { "docs/pnpm-lock.yaml": "" }, "docs"],
  ["a nested yarn lockfile without a root pin", bunRoot, { "docs/yarn.lock": "" }, "docs"],
  ["a nested npm lockfile beside a Bun-only root", bunRoot, { "docs/package-lock.json": "" }, "docs"],
  ["a nested Bun lockfile beside a Node-only root", nodeRoot, { "docs/bun.lock": "" }, "docs"],
  ["two lockfile families in one subdirectory", bunRoot, { "docs/bun.lock": "", "docs/package-lock.json": "" }, "docs"],
  ["a floating .python-version", bunRoot, { ".python-version": "3\n" }, "Python"],
  ["two versions in .python-version", bunRoot, { ".python-version": "3.14\n3.12\n" }, "Python"],
  ["a floating rust-toolchain", bunRoot, { "rust-toolchain": "nightly\n" }, "Rust"],
  ["an invalid package list", bunRoot, { ".delegatus/apt-packages": "Not A Package\n" }, "apt-packages"],
];
for (const selected of [false, true]) {
  const kind = selected ? "selected" : "automatic";
  for (const [name, root, extra, named] of unusable) test(`${kind}: ${name} is skipped and the ready environment stays ready`, async () => {
    const f = await readyOn(root, selected), before = script(f);
    declare(f, { ...root, ...extra });
    for (let visit = 0; visit < 2; visit++) expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(writes(f)).toBe(0); expect(script(f)).toBe(before);
    expect(binding(f)).toMatchObject({ state: "ready", code: null, reason: expect.stringContaining("Skipped setup: ") });
    expect(binding(f).reason).toContain(named);
    declare(f, root); await f.prepare();
    expect(binding(f).reason).toBeNull();
  });

  for (const [name, extra, step] of [["nine nested lockfiles", nine, "bun install --frozen-lockfile (app0)"],
    ["one valid nested lockfile", { "web/bun.lock": "" }, "bun install --frozen-lockfile (web)"],
    ["an exact .python-version", { ".python-version": "3.14\n" }, "Python 3.14 on the system PATH"]] as const)
    test(`${kind}: ${name} keep${name.startsWith("nine") ? "" : "s"} the ready environment ready`, async () => {
      const f = await readyOn(bunRoot, selected), before = script(f), files = { ...bunRoot, ...extra };
      declare(f, files);
      for (let visit = 0; visit < 2; visit++) expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(selected ? before : deriveRepositorySetup(files).installScript);
      expect(approvals(f)).toBe(selected ? 0 : 1);
      if (selected) { expect(writes(f)).toBe(0); expect(binding(f).reason).toContain(`Recommended setup missing from the selected environment: ${step}`); }
      if (name.startsWith("nine")) expect(binding(f).reason).toContain("more than 8 subdirectories");
      else if (!selected) expect(binding(f).reason).toBeNull();
    });
}

test("a selected environment keeps the full script, and still needs every root step", async () => {
  const files = { ...bunRoot, "web/bun.lock": "", ".python-version": "3.14\n" };
  const f = fixture({ setupFiles: files });
  setCodexCloudEnvironmentId(f.input.project, environmentId);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  expect(binding(f).reason).toBeNull();
  // A declaration that stops being usable leaves the selected environment alone.
  declare(f, { ...files, ".python-version": "3\n" });
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  declare(f, { ...files, ".bun-version": "1.4.1" });
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Selected environment requires setup: Bun 1.4.1") });
  expect(writes(f)).toBe(0);
});

const sha = (letter: string) => letter.repeat(40);
/** The real snapshot reader over a repository whose recursive listing can fail. */
function repository(f: Fixture, state: { listing: "ok" | "fails" | "truncated"; bun?: string; nested?: string[] }) {
  f.backend.dependencies.repositorySetup = (name, ref, guard) => readRepositorySetup(name, ref, guard, async args => {
    const endpoint = args[1]!, blob = (file: string, letter: string) => ({ path: file, type: "blob", mode: "100644", sha: sha(letter), size: 9 });
    if (endpoint.includes("/commits/")) return JSON.stringify({ sha: sha("a") });
    if (endpoint.includes("/blobs/")) return JSON.stringify({ encoding: "base64", content: Buffer.from(state.bun ?? "1.4.0").toString("base64") });
    if (!endpoint.endsWith("?recursive=1")) return JSON.stringify({ truncated: false, tree: [blob(".bun-version", "b"), blob("bun.lock", "c"), { path: "web", type: "tree", mode: "040000", sha: sha("d") }] });
    if (state.listing === "fails") throw new Error("provider unavailable");
    return JSON.stringify({ truncated: state.listing === "truncated", tree: state.listing === "truncated" ? [] : (state.nested ?? ["web/bun.lock"]).map(file => blob(file, "e")) });
  });
}
const full = deriveRepositorySetup({ ...bunRoot, "web/bun.lock": "" }).installScript;

for (const failure of ["fails", "truncated"] as const) {
  test(`automatic: a listing that ${failure} after it worked starts no approval`, async () => {
    const f = fixture({ installScript: deriveRepositorySetup(bunRoot).installScript, setupFiles: bunRoot });
    const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state);
    for (const listing of ["ok", failure, "ok", failure] as const) {
      state.listing = listing;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(full); expect(approvals(f)).toBe(1);
      if (listing === "ok") expect(binding(f).reason).toBeNull();
      else expect(binding(f).reason).toContain("could not be listed");
    }
    // "None found" is an answer: the step goes away once.
    Object.assign(state, { listing: "ok", nested: [] });
    expect(await f.prepare()).toMatchObject({ state: "ready" });
    expect(script(f)).not.toContain('(cd "web"'); expect(approvals(f)).toBe(2);
  });

  for (const installed of ["root", "full"] as const) test(`selected: a listing that ${failure} never refuses the ${installed} script`, async () => {
    const f = fixture({ installScript: installed === "full" ? full : deriveRepositorySetup(bunRoot).installScript, setupFiles: bunRoot });
    setCodexCloudEnvironmentId(f.input.project, environmentId);
    const state: Parameters<typeof repository>[1] = { listing: failure }; repository(f, state);
    for (const listing of [failure, "ok", failure, "ok"] as const) {
      state.listing = listing;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    }
    expect(writes(f)).toBe(0);
  });
}

test("a first preparation with an unavailable listing adopts the nested steps already in the environment", async () => {
  const f = fixture({ installScript: full, setupFiles: bunRoot }); repository(f, { listing: "fails" });
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(writes(f)).toBe(0); expect(script(f)).toBe(full);
});

test("a root pin that changes while the listing is unavailable is repaired once and keeps the nested steps", async () => {
  const f = fixture({ installScript: full, setupFiles: bunRoot });
  const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  const changed = deriveRepositorySetup({ ...bunRoot, ".bun-version": "1.4.1", "web/bun.lock": "" }).installScript;
  for (const listing of ["fails", "ok"] as const) {
    Object.assign(state, { listing, bun: "1.4.1" });
    expect(await f.prepare()).toMatchObject({ state: "ready" });
    expect(script(f)).toBe(changed); expect(approvals(f)).toBe(1);
  }
});

for (const create of [false, true]) test(`a listing that fails during a pending ${create ? "creation" : "repair"} keeps its one approval`, async () => {
  const options = { create, pending: true, setupFiles: bunRoot, ...(create ? {} : { installScript: deriveRepositorySetup(bunRoot).installScript }) };
  const f = fixture(options);
  const state: Parameters<typeof repository>[1] = { listing: "ok" }; repository(f, state);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  state.listing = "fails"; f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "pending" });
  options.pending = false; f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  state.listing = "ok";
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(full); expect(approvals(f)).toBe(1);
});

test("a skipped declaration stays visible to another process", async () => {
  const f = fixture({ installScript: deriveRepositorySetup(bunRoot).installScript, setupFiles: { ...bunRoot, ".python-version": "3\n" } });
  expect(await restart(f)).toMatchObject({ state: "ready", environmentId });
  expect((await restart(f, "read-binding")).rows[0]).toMatchObject({ state: "ready", code: null, reason: expect.stringContaining("Python") });
});

test("setup text for the longest package list still fits the persisted reason", async () => {
  const list = Array.from({ length: 32 }, (_, index) => `${"p".repeat(60)}${String(index).padStart(2, "0")}`).join("\n");
  const f = fixture({ installScript: "", setupFiles: { ...bunRoot, ".delegatus/apt-packages": list } });
  setCodexCloudEnvironmentId(f.input.project, environmentId);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("(more omitted)") });
  f.backend.configs.get(environmentId)!.install_script = deriveRepositorySetup(bunRoot).installScript; f.advance(2000);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(binding(f).reason).toContain("Recommended setup missing");
});
