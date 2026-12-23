import { afterEach, expect, test } from "bun:test";
import { approvals, binding, bodyOf, bunRoot, declarationTestContext, declare, environmentId, full, hosted, nodeRoot, repository, script, sealed, writes } from "./codexCloudEnvironments.declarations.fixture";
import { deriveRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";
import { setCodexCloudEnvironmentId } from "./settings";

const { fixture, readyOn, restart, cleanup } = declarationTestContext();
afterEach(cleanup);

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
  // One environment per root meets every shape in turn; it is ready before each.
  for (const [rootName, root] of [["Bun", bunRoot], ["Node", nodeRoot]] as const) test(`${kind}: each unusable declaration beside a ${rootName} root is skipped and the ready environment stays ready`, async () => {
    const f = await readyOn(root, selected), before = script(f), shapes = unusable.filter(shape => shape[1] === root);
    expect(shapes.length).toBeGreaterThan(0);
    for (const [name, , extra, named] of shapes) {
      declare(f, { ...root, ...extra });
      expect(await f.prepare(), name).toMatchObject({ state: "ready", environmentId });
      expect(writes(f), name).toBe(0); expect(script(f), name).toBe(before);
      const { state, code, reason } = binding(f);
      expect({ state, code }, name).toEqual({ state: "ready", code: null });
      expect(reason, name).toStartWith("Skipped setup: "); expect(reason, name).toContain(named);
    }
    // Visited again unchanged, then without the declaration.
    expect(await f.prepare()).toMatchObject({ state: "ready", environmentId }); expect(writes(f)).toBe(0);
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
