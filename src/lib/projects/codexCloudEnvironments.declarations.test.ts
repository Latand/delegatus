import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cloudEnvironmentTestContext } from "./codexCloudEnvironments.fixture";
import { deriveRepositorySetup, readRepositorySetup, unavailable, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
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
  ["an oversized Python version", bunRoot, { ".python-version": `3.${"1".repeat(17_000)}\n` }, "Python"],
  ["an oversized Rust channel", bunRoot, { "rust-toolchain": `1.${"8".repeat(60_000)}\n` }, "Rust"],
  ["an oversized Rust channel in TOML", bunRoot, { "rust-toolchain.toml": `[toolchain]\nchannel = "1.${"8".repeat(60_000)}"\n` }, "Rust"],
  ["several Python versions in .tool-versions", bunRoot, { ".tool-versions": "python 3.12 3.13\n" }, "Python"],
  ["several Rust versions in .tool-versions", bunRoot, { ".tool-versions": "rust 1.85.0 1.84.0\n" }, "Rust"],
  ["a Rust list without its comma", bunRoot, { "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\ncomponents = ["clippy" "rustfmt"]\n' }, "not valid TOML"],
  ["a Rust list of nothing but commas", bunRoot, { "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\ncomponents = [,,]\n' }, "not valid TOML"],
  ["a repeated Rust table with spaces in its name", bunRoot, { "rust-toolchain.toml": '[toolchain]\nchannel = "1.84"\n[ toolchain ]\nchannel = "1.85"\n' }, "not valid TOML"],
  ["an oversized package name", bunRoot, { ".delegatus/apt-packages": "p".repeat(60_000) }, "apt-packages"],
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
    const endpoint = args[1]!, blob = (file: string, letter: string) => ({ path: file, type: "blob", mode: "100644", sha: sha(letter), size: letter === "b" ? (state.bun ?? "1.4.0").length : 9 });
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
      else expect(binding(f).reason).toContain("Lockfiles in subdirectories could not be read");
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

/** The entry for a file in a root, recursive or package-directory listing. */
const listed = (response: { tree?: Record<string, unknown>[] }, file: string) => response.tree?.find(entry => entry.path === file || `.delegatus/${entry.path}` === file) ?? {};
/** What a provider response can lack while it still parses as JSON. */
const damage: Record<string, (response: { tree?: Record<string, unknown>[]; truncated?: unknown; content?: string }, file: string) => void> = {
  "an entry without its mode": (response, file) => { delete listed(response, file).mode; },
  "an entry without its type": (response, file) => { delete listed(response, file).type; },
  "an entry without its hash": (response, file) => { delete listed(response, file).sha; },
  "a file entry without its size": (response, file) => { delete listed(response, file).size; },
  "a listing that does not say whether it is whole": response => { delete response.truncated; },
  "invalid Base64": response => { if (response.content) response.content = `*${response.content.slice(1)}`; },
  "content cut short": response => { if (response.content) response.content = Buffer.from(response.content, "base64").subarray(0, -1).toString("base64"); },
};
type Broken = "listing" | "directory" | "directory truncated" | "python" | "rust" | "package file";
/** The real snapshot reader over whole repository contents, where any single
 * read of an additional declaration can fail. */
function hosted(f: Fixture, state: { files: RepositorySetupFiles; broken?: Broken; damaged?: { how: string; file: string }; links?: string[] }) {
  const shas = new Map<string, string>(), id = (name: string) => { const known = shas.get(name) ?? (shas.size + 16).toString(16).padStart(40, "0"); shas.set(name, known); return known; };
  const blob = (name: string, as = name) => ({ path: as, type: "blob", mode: state.links?.includes(name) ? "120000" : "100644", sha: id(name), size: state.files[name]!.length });
  const failing: Partial<Record<Broken, string>> = { python: ".python-version", rust: "rust-toolchain.toml", "package file": ".delegatus/apt-packages" };
  f.backend.dependencies.repositorySetup = (name, ref, guard) => readRepositorySetup(name, ref, guard, async args => {
    const text = await answer(args), damaged = state.damaged, response = JSON.parse(text);
    // Damage only what concerns the one declaration, wherever it is listed or read.
    if (!damaged || response.encoding && !args[1]!.endsWith(id(damaged.file))) return text;
    damage[damaged.how]!(response, damaged.file); return JSON.stringify(response);
  });
  const answer = async (args: string[]) => {
    const endpoint = args[1]!, names = Object.keys(state.files);
    if (endpoint.includes("/commits/")) return JSON.stringify({ sha: id("commit") });
    if (endpoint.includes("/blobs/")) {
      const file = names.find(candidate => endpoint.endsWith(id(candidate)))!;
      if (state.broken && failing[state.broken] === file) throw new Error("provider unavailable");
      return JSON.stringify({ encoding: "base64", content: Buffer.from(state.files[file]!).toString("base64") });
    }
    if (endpoint.endsWith(id("directory:.delegatus"))) {
      if (state.broken === "directory") throw new Error("provider unavailable");
      const truncated = state.broken === "directory truncated";
      return JSON.stringify({ truncated, tree: truncated ? [] : names.filter(file => file === ".delegatus/apt-packages").map(file => blob(file, "apt-packages")) });
    }
    if (endpoint.endsWith("?recursive=1")) {
      if (state.broken === "listing") throw new Error("provider unavailable");
      return JSON.stringify({ truncated: false, tree: names.map(file => blob(file)) });
    }
    return JSON.stringify({ truncated: false, tree: [...names.filter(file => !file.includes("/")).map(file => blob(file)),
      ...[".delegatus", "web"].map(directory => ({ path: directory, type: "tree", mode: "040000", sha: id(`directory:${directory}`) }))] });
  };
}
const everything: RepositorySetupFiles = { ...bunRoot, "web/bun.lock": "", ".python-version": "3.14\n", ".delegatus/apt-packages": "jq\n",
  "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\ncomponents = ["clippy"]\n' };
const declared: Record<Broken, string> = { listing: "web/bun.lock", directory: ".delegatus/apt-packages", "directory truncated": ".delegatus/apt-packages",
  "package file": ".delegatus/apt-packages", python: ".python-version", rust: "rust-toolchain.toml" };
const without = (name: string) => Object.fromEntries(Object.entries(everything).filter(([file]) => file !== name));
for (const broken of Object.keys(declared) as Broken[]) {
  for (const selected of [false, true]) test(`${selected ? "selected" : "automatic"}: a failed read (${broken}) keeps the ready script until a complete read removes the step`, async () => {
    const complete = deriveRepositorySetup(everything).installScript;
    const f = fixture({ installScript: complete, setupFiles: bunRoot });
    if (selected) setCodexCloudEnvironmentId(f.input.project, environmentId);
    const state: Parameters<typeof hosted>[1] = { files: everything }; hosted(f, state);
    // The first preparation already meets the outage.
    for (const next of [broken, undefined, broken] as const) {
      state.broken = next;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(complete); expect(writes(f)).toBe(0);
      if (next) expect(binding(f).reason).toContain("could not be read"); else expect(binding(f).reason).toBeNull();
    }
    Object.assign(state, { files: without(declared[broken]), broken: undefined });
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(approvals(f)).toBe(selected ? 0 : 1);
    if (!selected) expect(script(f)).toBe(deriveRepositorySetup(state.files).installScript);
  });

  test(`automatic: a failed read (${broken}) follows the script the provider runs now, not an older saved one`, async () => {
    const f = fixture({ installScript: deriveRepositorySetup(without(declared[broken])).installScript, setupFiles: bunRoot });
    const state: Parameters<typeof hosted>[1] = { files: without(declared[broken]) }; hosted(f, state);
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    const current = deriveRepositorySetup(everything).installScript;
    f.backend.configs.get(environmentId)!.install_script = current;
    Object.assign(state, { files: everything, broken });
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(current); expect(writes(f)).toBe(0);
  });

  test(`a failed read (${broken}) during a pending repair keeps the script under approval`, async () => {
    const options = { pending: true, setupFiles: bunRoot, installScript: deriveRepositorySetup(bunRoot).installScript };
    const f = fixture(options);
    const state: Parameters<typeof hosted>[1] = { files: everything }; hosted(f, state);
    expect(await f.prepare()).toMatchObject({ state: "pending" });
    state.broken = broken; options.pending = false; f.advance(2001);
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(deriveRepositorySetup(everything).installScript); expect(approvals(f)).toBe(1);
  });
}

const extraFiles = { "web/bun.lock": "nested", ".delegatus/apt-packages": "packages", ".python-version": "python", "rust-toolchain.toml": "rust" } as const;
test("every way a response can be damaged is a failed read of whichever declaration it concerns", async () => {
  const complete = deriveRepositorySetup(everything).installScript;
  for (const how of Object.keys(damage)) for (const [file, kind] of Object.entries(extraFiles)) {
    if (kind === "nested" && ["invalid Base64", "content cut short"].includes(how)) continue; // its body is never read
    const reader = { backend: { dependencies: {} } } as unknown as Fixture; hosted(reader, { files: everything, damaged: { how, file } });
    const files = await reader.backend.dependencies.repositorySetup!("sample/project", "main", () => {});
    expect(files, `${how}: ${file}`).toHaveProperty([unavailable[kind]]);
    expect(deriveRepositorySetup(files, complete).installScript, `${how}: ${file}`).toBe(complete);
  }
});
for (const selected of [false, true]) for (const [how, file] of [["an entry without its mode", "web/bun.lock"], ["an entry without its mode", ".python-version"], ["invalid Base64", ".python-version"], ["content cut short", ".python-version"]] as const)
  test(`${selected ? "selected" : "automatic"}: ${how} for ${file} keeps the ready script`, async () => {
    const complete = deriveRepositorySetup(everything).installScript, f = fixture({ installScript: complete, setupFiles: bunRoot });
    if (selected) setCodexCloudEnvironmentId(f.input.project, environmentId);
    const state: Parameters<typeof hosted>[1] = { files: everything }; hosted(f, state);
    for (const damaged of [{ how, file }, undefined, { how, file }]) {
      state.damaged = damaged;
      expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
      expect(script(f)).toBe(complete); expect(writes(f)).toBe(0);
      if (damaged) expect(binding(f).reason).toContain("could not be read"); else expect(binding(f).reason).toBeNull();
    }
  });

for (const selected of [false, true]) test(`${selected ? "selected" : "automatic"}: a nested lockfile that is a symbolic link is reported and the ready environment stays ready`, async () => {
  const f = await readyOn(bunRoot, selected), before = script(f);
  hosted(f, { files: { ...bunRoot, "web/bun.lock": "../bun.lock" }, links: ["web/bun.lock"] });
  for (let visit = 0; visit < 2; visit++) expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(before); expect(writes(f)).toBe(0);
  expect(binding(f).reason).toBe("Skipped setup: Repository lockfile web/bun.lock is not a regular file");
});

test("a script whose declaration is no longer accepted is regenerated when automatic and reported when selected", async () => {
  // The first revision of this setup also accepted a version part of any length.
  const body = bodyOf(deriveRepositorySetup({ ...bunRoot, ".python-version": "3.12\n" }).installScript);
  const older = sealed(body.replaceAll("3.12", "3.00012")), files = { ...bunRoot, ".python-version": "3.00012\n" };
  const automatic = fixture({ installScript: older, setupFiles: files });
  for (let visit = 0; visit < 2; visit++) expect(await automatic.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(automatic)).toBe(deriveRepositorySetup(bunRoot).installScript); expect(approvals(automatic)).toBe(1);
  expect(binding(automatic).reason).toContain("Skipped setup: Repository declares no exact Python version pin");
  const selected = fixture({ installScript: older, setupFiles: files });
  setCodexCloudEnvironmentId(selected.input.project, environmentId);
  expect(await selected.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Selected environment requires setup: Bun 1.4.0") });
  expect(script(selected)).toBe(older); expect(writes(selected)).toBe(0);
});

test("a repair interrupted before its draft holds the script still approves the full script during an outage", async () => {
  const f = fixture({ setupFiles: bunRoot, installScript: deriveRepositorySetup(bunRoot).installScript });
  const state: Parameters<typeof hosted>[1] = { files: bunRoot }; hosted(f, state);
  expect(await f.prepare()).toMatchObject({ state: "ready" });
  const fetch = f.backend.dependencies.fetch; let refuse = true;
  f.backend.dependencies.fetch = async (url, init) => refuse && init?.method === "PATCH" ? Response.json({}, { status: 500 }) : fetch(url, init);
  state.files = everything;
  expect(await f.prepare()).toMatchObject({ state: "unavailable" });
  refuse = false; state.broken = "listing"; f.advance(2001);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(deriveRepositorySetup(everything).installScript); expect(approvals(f)).toBe(1);
});

const only: [string, RepositorySetupFiles, RepositorySetupFiles, string][] = [
  ["Python", { ".python-version": "3.12\n" }, { "rust-toolchain": "1.85.0\n" }, "Python 3.12"],
  ["Rust", { "rust-toolchain": "1.85.0\n" }, { ".python-version": "3.12\n" }, "Rust 1.85.0"],
  ["a package list", { ".delegatus/apt-packages": "jq\n" }, { "rust-toolchain": "1.85.0\n" }, "System packages: jq"],
];
for (const [name, files, other, step] of only) test(`selected: a repository whose only setup is ${name} still requires it`, async () => {
  const f = fixture({ installScript: deriveRepositorySetup(other).installScript, setupFiles: files });
  setCodexCloudEnvironmentId(f.input.project, environmentId);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining(step) });
  expect(binding(f).code).toBe("setup_script_missing");
  // More than required is enough; the bare root of another repository is not.
  for (const [installed, state] of [[{ ...files, ...other }, "ready"], [bunRoot, "unavailable"], [files, "ready"]] as const) {
    f.backend.configs.get(environmentId)!.install_script = deriveRepositorySetup(installed).installScript; f.advance(15 * 60_000);
    expect(await f.prepare()).toMatchObject({ state });
  }
  expect(writes(f)).toBe(0);
});

for (const broken of ["directory", "python", "rust"] as const) test(`a repository whose only setup could not be read (${broken}) is retried, not refused for having none`, async () => {
  const name = declared[broken], files = { [name]: everything[name]! };
  const f = fixture({ installScript: deriveRepositorySetup(files).installScript, setupFiles: files });
  const state: Parameters<typeof hosted>[1] = { files, broken }; hosted(f, state);
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  f.backend.configs.get(environmentId)!.install_script = "";
  expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
  expect(script(f)).toBe(deriveRepositorySetup(files).installScript);
  const fresh = fixture({ create: true, setupFiles: files }); hosted(fresh, state);
  expect(await fresh.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("repository_setup_unavailable") });
  expect(writes(fresh)).toBe(0);
  state.broken = undefined; fresh.advance(2001);
  expect(await fresh.prepare()).toMatchObject({ state: "ready" });
});

/** A checksum is computed over any text, so it proves no generated structure. */
const sealed = (body: string) => `# Delegatus repository setup v1\n# sha256:${createHash("sha256").update(body).digest("hex")}\n${body}`;
const bodyOf = (text: string) => text.split("\n").slice(2).join("\n");
const tampered: [string, string][] = [
  ["a foreign command after the generated ones", sealed(bodyOf(full) + "echo operator\n")],
  ["a changed nested command", sealed(bodyOf(full).replace('(cd "web" && bun install --frozen-lockfile)', '(cd "web" && bun install; reboot)'))],
  ["a foreign command between marker comments", sealed(bodyOf(full).replace('(cd "web"', '# Additional setup\necho operator\n# End of additional setup\n(cd "web"'))],
  ["a nested directory no listing would return", sealed(bodyOf(full).replace('"web"', '"$(id)"'))],
];
for (const [name, text] of tampered) test(`a script with ${name} is neither accepted nor mined for installs`, async () => {
  const f = fixture({ installScript: text, setupFiles: bunRoot }); repository(f, { listing: "fails" });
  setCodexCloudEnvironmentId(f.input.project, environmentId);
  expect(await f.prepare()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("Selected environment requires setup") });
  expect(writes(f)).toBe(0); expect(script(f)).toBe(text);
  const automatic = fixture({ installScript: text, setupFiles: bunRoot }); repository(automatic, { listing: "fails" });
  expect(await automatic.prepare()).toMatchObject({ state: "ready" });
  expect(script(automatic)).toBe(deriveRepositorySetup(bunRoot).installScript);
});

// Written out by the revision that introduced nested installs, for a Bun root with web/bun.lock.
const earlier = [
  "# Delegatus repository setup v1",
  "# sha256:2cb363d46a04a7b86893be447305e01edc005add619d07d1f6a64f9cc5fe2106",
  "set -eu",
  "export PATH=/usr/local/bin:/usr/bin:/bin",
  "setup_tmp=$(mktemp -d)",
  "trap 'rm -rf \"$setup_tmp\"' EXIT",
  "cd \"$(git rev-parse --show-toplevel)\"",
  "case \"$(uname -m)\" in x86_64) bun_arch=x64-baseline ;; aarch64|arm64) bun_arch=aarch64 ;; *) echo \"Unsupported Bun architecture\" >&2; exit 1 ;; esac",
  "curl -fsSL \"https://github.com/oven-sh/bun/releases/download/bun-v1.4.0/bun-linux-$bun_arch.zip\" -o \"$setup_tmp/bun.zip\"",
  "unzip -q \"$setup_tmp/bun.zip\" -d \"$setup_tmp\"",
  "install -m 0755 \"$setup_tmp/bun-linux-$bun_arch/bun\" /usr/local/bin/bun",
  "ln -sf /usr/local/bin/bun /usr/local/bin/bunx",
  "test \"$(env -i PATH=/usr/local/bin:/usr/bin:/bin bun --version)\" = \"1.4.0\"",
  "bun install --frozen-lockfile",
  "(cd \"web\" && bun install --frozen-lockfile)",
  "",
].join("\n");
for (const selected of [false, true]) test(`${selected ? "selected" : "automatic"}: a script an earlier revision generated stays accepted, also when the first listing fails`, async () => {
  const f = fixture({ installScript: earlier, setupFiles: bunRoot });
  if (selected) setCodexCloudEnvironmentId(f.input.project, environmentId);
  const state: Parameters<typeof repository>[1] = { listing: "fails" }; repository(f, state);
  for (const listing of ["fails", "ok", "truncated"] as const) {
    state.listing = listing;
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId });
    expect(script(f)).toBe(earlier); expect(writes(f)).toBe(0);
  }
});
