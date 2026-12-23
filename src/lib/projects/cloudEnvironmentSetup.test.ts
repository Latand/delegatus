import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { deriveRepositorySetup, generatedRepositorySetup, readGeneratedSetup, readRepositorySetup, setupMarker, unavailable, type RepositorySetupFiles } from "./cloudEnvironmentSetup";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

test("Dockerfile pins derive both runtimes and the frozen Bun lockfile install", () => {
  const result = deriveRepositorySetup({ Dockerfile: "FROM node:22.16.0-bookworm-slim\nRUN npm install -g bun@1.4.0\n",
    "package.json": JSON.stringify({ engines: { node: ">=20.9.0", bun: ">=1.4.0" } }), "bun.lock": "" });
  expect(result.reason).toBeNull();
  expect(result.steps).toEqual(["Node 22.16.0 on the system PATH", "Bun 1.4.0 on the system PATH", "bun install --frozen-lockfile"]);
  expect(result.installScript).toContain('/usr/local/bin/bun');
  expect(result.installScript).toContain('env -i PATH=/usr/local/bin:/usr/bin:/bin bun --version');
  expect(result.installScript).toContain('= "1.4.0"');
  expect(result.installScript).toContain('= "v22.16.0"');
  expect(generatedRepositorySetup(result.installScript)).toBe(true);
  expect(generatedRepositorySetup(result.installScript + "echo edited\n")).toBe(false);
});

test("Docker distribution suffixes retain stable pins while prerelease tags refuse setup", () => {
  for (const [toolchain, dockerfile] of [
    ["Node", "FROM node:22.16.0-bookworm-slim"],
    ["Bun", "FROM oven/bun:1.4.0-slim"],
  ]) {
    const setup = deriveRepositorySetup({ Dockerfile: dockerfile });
    expect(setup.reason).toBeNull();
    expect(setup.steps).toContain(`${toolchain} ${toolchain === "Node" ? "22.16.0" : "1.4.0"} on the system PATH`);
  }
  for (const dockerfile of ["FROM node:22.16.0-rc.1", "FROM oven/bun:1.4.0-canary.1"]) {
    const setup = deriveRepositorySetup({ Dockerfile: dockerfile });
    expect(setup.reason).toContain("unsupported or ambiguous runtime image tag");
    expect(setup.installScript).not.toContain(dockerfile.includes("node:") ? "node-v22.16.0" : "bun-v1.4.0");
  }
  expect(deriveRepositorySetup({ ".node-version": "22.16.0", Dockerfile: "FROM node:22.16.0-rc.1" }).reason)
    .toContain("unsupported or ambiguous runtime image tag");
});

test("Dockerfile COPY and RUN heredoc payloads cannot declare runtimes", () => {
  const payloads = [
    "FROM ubuntu:24.04\nCOPY <<'EXAMPLE' /example.txt\nFROM node:22.16.0\nEXAMPLE",
    "FROM ubuntu:24.04\nRUN <<'EXAMPLE'\nFROM node:22.16.0\nRUN npm install -g bun@1.4.0\nEXAMPLE",
  ];
  for (const Dockerfile of payloads) {
    const setup = deriveRepositorySetup({ Dockerfile });
    expect(setup.reason).toContain("no exact");
    expect(setup.steps).toEqual([]);
    expect(setup.installScript).not.toContain("node-v22.16.0");
    expect(setup.installScript).not.toContain("bun-v1.4.0");
  }
  const declaredAfterHeredoc = deriveRepositorySetup({ Dockerfile:
    "FROM ubuntu:24.04\nCOPY <<'EXAMPLE' /example.txt\nFROM node:22.16.0\nEXAMPLE\nFROM node:22.16.0" });
  expect(declaredAfterHeredoc.reason).toBeNull();
  expect(declaredAfterHeredoc.steps).toEqual(["Node 22.16.0 on the system PATH"]);
});

test("repeated unsupported Docker runtime tags yield a bounded, deduplicated diagnosis", () => {
  const Dockerfile = Array.from({ length: 40 }, (_, index) => `FROM node:22.16.0-rc.1 AS build${index}`).join("\n");
  const setup = deriveRepositorySetup({ ".node-version": "22.16.0", Dockerfile });
  expect(setup.reason).toContain("unsupported or ambiguous runtime image tag");
  expect(setup.reason!.length).toBeLessThanOrEqual(2000);
  expect(setup.reason!.match(/unsupported or ambiguous runtime image tag/g)).toHaveLength(1);
  expect(setup.steps).toContain("Node 22.16.0 on the system PATH");
});

test("full heredoc words remove quotes before finding payload terminators", () => {
  for (const word of ["'DOC'END", '"DOC"END', "DOC'END'", "D'O'\"C\"END", "DOC\\END"]) {
    const Dockerfile = `FROM ubuntu:24.04\nCOPY <<${word} /example.txt\nDOC\nFROM node:22.16.0\nDOCEND\n`;
    const payload = deriveRepositorySetup({ Dockerfile });
    expect(payload.reason).toContain("no exact");
    expect(payload.steps).toEqual([]);
    const after = deriveRepositorySetup({ Dockerfile: Dockerfile + "FROM node:22.17.0\n" });
    expect(after.reason).toBeNull();
    expect(after.steps).toEqual(["Node 22.17.0 on the system PATH"]);
  }
});

test("quoted spaces, multiple heredocs and tab-stripped terminators keep payloads opaque", () => {
  const Dockerfile = "FROM ubuntu:24.04\nCOPY <<-'DOC END' <<NEXT'END' /examples/\n\tFROM node:22.16.0\n\tDOC END\nNEXT\nRUN npm install -g bun@1.3.3\nNEXTEND\n";
  expect(deriveRepositorySetup({ Dockerfile }).steps).toEqual([]);
  const after = deriveRepositorySetup({ Dockerfile: Dockerfile + "RUN npm install -g bun@1.4.0\n" });
  expect(after.reason).toBeNull();
  expect(after.steps).toEqual(["Bun 1.4.0 on the system PATH"]);
});

test("incomplete or ambiguous heredoc words cannot expose later payload pins", () => {
  for (const word of ["'DOC", "DOC;END", "DOC${SUFFIX}", '"DOC${SUFFIX}"']) {
    const setup = deriveRepositorySetup({ Dockerfile: `FROM ubuntu:24.04\nCOPY <<${word} /example.txt\nDOC\nFROM node:22.16.0\nDOCEND\n` });
    expect(setup.reason).toContain("no exact");
    expect(setup.steps).toEqual([]);
  }
});

const bunPins: Record<string, RepositorySetupFiles> = {
  ".bun-version": { ".bun-version": "1.4.0" },
  ".tool-versions": { ".tool-versions": "bun 1.4.0\n" },
  packageManager: { "package.json": '{"packageManager":"bun@1.4.0"}' },
  engines: { "package.json": '{"engines":{"bun":"1.4.0"}}' },
  Dockerfile: { Dockerfile: "FROM oven/bun:1.4.0-slim" },
};
for (const [source, files] of Object.entries(bunPins)) test(`an exact Bun pin from ${source} needs no guessed version`, () => {
  const setup = deriveRepositorySetup(files);
  expect(setup.reason).toBeNull(); expect(setup.steps).toEqual(["Bun 1.4.0 on the system PATH"]);
  expect(setup.installScript).not.toContain("install --frozen-lockfile");
});

const nodePins: RepositorySetupFiles[] = [
  { ".node-version": "22.16.0" }, { ".nvmrc": "v22.16.0" },
  { ".tool-versions": "nodejs 22.16.0\n" }, { "package.json": '{"engines":{"node":"22.16.0"}}' },
];
for (const files of nodePins) test(`Node-only ${Object.keys(files)[0]} derives npm ci only with a lockfile`, () => {
  const setup = deriveRepositorySetup({ ...files, "package-lock.json": "" });
  expect(setup.reason).toBeNull(); expect(setup.steps).toEqual(["Node 22.16.0 on the system PATH", "npm ci"]);
  expect(setup.installScript).not.toContain("bun --version");
  expect(deriveRepositorySetup(files).installScript).not.toContain("npm ci");
});

test("no pins, ranges, floating tags, conflicts and shell input refuse derivation", () => {
  const invalid: RepositorySetupFiles[] = [{}, { "package.json": '{"engines":{"bun":">=1.4.0"}}' }, { ".bun-version": "latest" },
    { ".bun-version": "1.4.0$(echo unsafe)" }, { ".bun-version": "1.4.0", Dockerfile: "FROM oven/bun:1.3.3" },
    { "bun.lock": "" }, { "package-lock.json": "" }, { "package.json": "invalid" }];
  for (const files of invalid) {
    expect(deriveRepositorySetup(files).reason).not.toBeNull();
  }
  expect(deriveRepositorySetup({ ".bun-version": "1.4.0", "bun.lock": "", "package-lock.json": "" }).reason).toContain("conflicting");
});

test("pinned alternate package managers use their frozen install", () => {
  for (const [manager, lock, command] of [["pnpm@10.1.0", "pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
    ["yarn@1.22.22", "yarn.lock", "yarn install --frozen-lockfile"], ["yarn@4.1.0", "yarn.lock", "yarn install --immutable"]]) {
    const result = deriveRepositorySetup({ ".node-version": "22.16.0", "package.json": JSON.stringify({ packageManager: manager }), [lock!]: "" });
    expect(result.reason).toBeNull(); expect(result.installScript).toContain(command!);
    const distribution = manager === "yarn@4.1.0" ? "@yarnpkg/cli-dist@4.1.0" : manager;
    expect(result.installScript).toContain(`npm install --global --prefix /usr/local ${distribution}`);
    const withoutLock = deriveRepositorySetup({ ".node-version": "22.16.0", "package.json": JSON.stringify({ packageManager: manager }) });
    expect(withoutLock.reason).toBeNull(); expect(withoutLock.installScript).toContain(`npm install --global --prefix /usr/local ${distribution}`);
    expect(withoutLock.installScript).not.toContain(command!);
  }
  expect(deriveRepositorySetup({ ".node-version": "22.16.0", "pnpm-lock.yaml": "" }).reason).toContain("pnpm");
  expect(deriveRepositorySetup({ ".node-version": "22.16.0", "package.json": '{"packageManager":"pnpm@latest"}' }).reason).toContain("exact packageManager");
});

test("only allowlisted pin values enter the script", () => {
  const result = deriveRepositorySetup({ ".bun-version": "1.4.0", "package.json": JSON.stringify({
    name: "private-project-name", scripts: { postinstall: "private-command" }, config: { unrelated: "private-value" },
  }) });
  for (const value of ["private-project-name", "private-command", "private-value", "/home/", "/Users/", "HOME=", "latest"]) expect(result.installScript).not.toContain(value);
});

test("snapshot reads pin files to immutable blobs at the requested ref and skip lock bodies", async () => {
  const calls: string[][] = [], sha = "a".repeat(40), blob = "b".repeat(40);
  const files = await readRepositorySetup("sample/project", "release/pinned", () => {}, async args => {
    calls.push(args);
    if (args[1]!.includes("/commits/")) return JSON.stringify({ sha });
    if (args[1]!.includes("/trees/")) return JSON.stringify({ tree: [
      { path: ".bun-version", sha: blob, mode: "100644", type: "blob", size: 5 },
      { path: "bun.lock", sha, mode: "100644", type: "blob", size: 99999999 },
      { path: "unrelated", sha, mode: "100644", type: "blob", size: 99999999 },
    ], truncated: false });
    return JSON.stringify({ encoding: "base64", content: Buffer.from("1.4.0").toString("base64") });
  });
  expect(files).toEqual({ ".bun-version": "1.4.0", "bun.lock": "" });
  expect(calls.map(call => call[1])).toEqual(["repos/sample/project/commits/release%2Fpinned", `repos/sample/project/git/trees/${sha}`, `repos/sample/project/git/blobs/${blob}`]);
});

for (const mode of ["truncated", "symlink", "large", "authority"]) test(`snapshot refuses ${mode} without reading untrusted content`, async () => {
  let calls = 0;
  const guard = () => { if (mode === "authority" && calls) throw new Error("authority changed"); };
  await expect(readRepositorySetup("sample/project", "main", guard, async () => {
    calls++;
    return JSON.stringify(calls === 1 ? { sha: "a".repeat(40) } : { truncated: mode === "truncated", tree: [
      { path: ".bun-version", sha: "b".repeat(40), mode: mode === "symlink" ? "120000" : "100644", type: "blob", size: mode === "large" ? 70000 : 5 },
    ] });
  })).rejects.toThrow();
  expect(calls).toBe(mode === "authority" ? 1 : 2);
});

for (const wrongVersion of [false, true]) test(`generated Bun setup executes with a fake distribution and ${wrongVersion ? "refuses a wrong version" : "survives a fresh HOME"}`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-setup-shell-")); roots.push(root);
  const prefix = path.join(root, "system"), bin = path.join(prefix, "bin");
  fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(path.join(root, "home")); fs.mkdirSync(path.join(root, "other-home"));
  const write = (file: string, body: string) => fs.writeFileSync(file, "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o755 });
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const marker = path.join(root, "installed-dependencies");
  const distribution = path.join(root, "distribution");
  write(distribution, `case "$1" in --version) printf '%s\\n' '${wrongVersion ? "1.3.3" : "1.4.0"}' ;; install) test "$2" = --frozen-lockfile; touch ${quote(marker)} ;; esac`);
  write(path.join(bin, "uname"), "echo x86_64");
  write(path.join(bin, "git"), `test "$1 $2" = 'rev-parse --show-toplevel'; printf '%s\\n' ${quote(root)}`);
  write(path.join(bin, "curl"), 'test "$2" = https://github.com/oven-sh/bun/releases/download/bun-v1.4.0/bun-linux-x64-baseline.zip; test "$3" = -o; touch "$4"');
  write(path.join(bin, "unzip"), `test "$1" = -q; test "$3" = -d; mkdir -p "$4/bun-linux-x64-baseline"; cp ${quote(distribution)} "$4/bun-linux-x64-baseline/bun"`);
  const setup = deriveRepositorySetup({ ".bun-version": "1.4.0", "bun.lock": "" });
  // Relocate the system prefix for this shell rehearsal. All other commands
  // execute unchanged; the download and archive are owned local substitutes.
  const script = path.join(root, "setup.sh");
  fs.writeFileSync(script, setup.installScript.replaceAll("/usr/local", prefix));
  const result = spawnSync("/bin/bash", [script], { cwd: root, encoding: "utf8", env: { NODE_ENV: "test", HOME: path.join(root, "home"), PATH: "/usr/bin:/bin", TMPDIR: root } });
  expect(result.status, result.stderr).toBe(wrongVersion ? 1 : 0);
  expect(fs.existsSync(marker)).toBe(!wrongVersion);
  if (!wrongVersion) {
    const fresh = spawnSync("/usr/bin/env", ["-i", `HOME=${path.join(root, "other-home")}`, `PATH=${bin}:/usr/bin:/bin`, "bun", "--version"], { encoding: "utf8" });
    expect(fresh.status).toBe(0); expect(fresh.stdout).toBe("1.4.0\n");
  }
});

const rustToml = (body: string) => `[toolchain]\n${body}\n`;
test("rust-toolchain.toml and rust-toolchain pin Rust, and a Cargo root with no pin gets stable", () => {
  const pinned = deriveRepositorySetup({ "rust-toolchain.toml": rustToml('channel = "1.85.0"\ncomponents = ["clippy", "rustfmt"]\ntargets = ["wasm32-unknown-unknown"]\nprofile = "minimal"') });
  expect(pinned.reason).toBeNull();
  expect(pinned.steps).toEqual(["Rust 1.85.0 with clippy, rustfmt on the system PATH"]);
  expect(pinned.installScript).toContain("--profile minimal --default-toolchain 1.85.0 -c clippy -c rustfmt -t wasm32-unknown-unknown");
  expect(pinned.installScript).toContain('"rustc 1.85.0 "*');
  expect(pinned.installScript).toContain("cargo clippy --version");
  expect(generatedRepositorySetup(pinned.installScript)).toBe(true);
  const legacy = deriveRepositorySetup({ "rust-toolchain": "# pinned\n1.84\n" });
  expect(legacy.reason).toBeNull(); expect(legacy.steps).toEqual(["Rust 1.84 on the system PATH"]);
  expect(legacy.installScript).toContain('"rustc 1.84."*');
  const dated = deriveRepositorySetup({ "rust-toolchain.toml": rustToml('channel = "nightly-2025-01-30"') });
  expect(dated.reason).toBeNull(); expect(dated.installScript).toContain('"rustc "*"-nightly"*');
  const workspace = deriveRepositorySetup({ "Cargo.toml": "" });
  expect(workspace.reason).toBeNull();
  expect(workspace.steps).toEqual(["Rust stable (no pin declared) on the system PATH"]);
  expect(workspace.installScript).toContain("--default-toolchain stable");
  const toolVersions = deriveRepositorySetup({ ".tool-versions": "rust 1.85.0\n", "Cargo.toml": "" });
  expect(toolVersions.reason).toBeNull(); expect(toolVersions.steps).toEqual(["Rust 1.85.0 on the system PATH"]);
});

test("floating, conflicting and shell-shaped Rust declarations are skipped whole and never reach the script", () => {
  const refused: RepositorySetupFiles[] = [
    { "rust-toolchain.toml": rustToml('channel = "nightly"') }, { "rust-toolchain.toml": rustToml('channel = "beta"') },
    { "rust-toolchain": "stable\nnightly\n" }, { "rust-toolchain.toml": rustToml('channel = "1.85.0"\npath = "/opt/rust"') },
    { "rust-toolchain.toml": rustToml('channel = "1.85.0"\nprofile = "complete"') },
    { "rust-toolchain.toml": rustToml('channel = "1.85.0"\ncomponents = ["clippy; touch /tmp/owned"]') },
    { "rust-toolchain.toml": rustToml('channel = "1.85.0"\ntargets = ["$(id)"]') },
    { "rust-toolchain.toml": rustToml('channel = "1.85.0"'), "rust-toolchain": "1.84.0" },
    { "rust-toolchain.toml": rustToml('channel = "1.85.0"'), ".tool-versions": "rust 1.84.0\n" },
    { ".tool-versions": "rust latest\n" }, { "rust-toolchain.toml": "channel = \"1.85.0\"\n" },
  ];
  for (const files of refused) {
    const setup = deriveRepositorySetup({ ...files, ".bun-version": "1.4.0" });
    expect(setup.reason, JSON.stringify(files)).toBeNull();
    expect(setup.skipped.join("; "), JSON.stringify(files)).toMatch(/Rust|rust-toolchain/);
    expect(setup.installScript).toBe(deriveRepositorySetup({ ".bun-version": "1.4.0" }).installScript);
    // With nothing else to set up, the refusal names the unusable declaration.
    expect(deriveRepositorySetup(files).reason).toContain(setup.skipped[0]!);
  }
  const same = { "rust-toolchain.toml": rustToml('channel = "1.85.0"'), "rust-toolchain": rustToml('channel = "1.85.0"') };
  expect(deriveRepositorySetup(same).reason).toBeNull();
});

test(".python-version and .tool-versions pin Python for uv and skip anything inexact", () => {
  const minor = deriveRepositorySetup({ ".python-version": "3.14\n" });
  expect(minor.reason).toBeNull(); expect(minor.steps).toEqual(["Python 3.14 on the system PATH"]);
  expect(minor.installScript).toContain('"$uv_bin" python install 3.14');
  expect(minor.installScript).toContain('"Python 3.14."*');
  expect(minor.installScript.indexOf("uv_bin=$(command -v uv")).toBeLessThan(minor.installScript.indexOf("export PATH="));
  const exactPin = deriveRepositorySetup({ ".tool-versions": "python 3.14.1\n" });
  expect(exactPin.reason).toBeNull(); expect(exactPin.installScript).toContain('"Python 3.14.1"*');
  expect(exactPin.installScript).toContain("python3.14");
  expect(deriveRepositorySetup({ ".bun-version": "1.4.0" }).installScript).not.toContain("uv_bin");
  for (const value of ["system", "3", "pypy3.10", "3.14\n3.12\n", "3.14$(id)", ""]) {
    const setup = deriveRepositorySetup({ ".python-version": value, ".bun-version": "1.4.0" });
    expect(setup.reason, value).toBeNull(); expect(setup.skipped.join("; "), value).toContain("Python");
    expect(setup.installScript).toBe(deriveRepositorySetup({ ".bun-version": "1.4.0" }).installScript);
  }
  expect(deriveRepositorySetup({ ".python-version": "3.14", ".tool-versions": "python 3.13.0\n", ".bun-version": "1.4.0" }).skipped).toEqual(["Repository declares conflicting Python version pins"]);
});

test("a repository package list adds verified distribution packages and nothing else", () => {
  const setup = deriveRepositorySetup({ ".delegatus/apt-packages": "# client tools\npostgresql-client\nlibssl-dev  # headers\npostgresql-client\n", ".bun-version": "1.4.0" });
  expect(setup.reason).toBeNull();
  expect(setup.steps).toEqual(["System packages: libssl-dev postgresql-client", "Bun 1.4.0 on the system PATH"]);
  expect(setup.installScript).toContain("apt-get install -y -qq --no-install-recommends libssl-dev postgresql-client");
  expect(setup.installScript).toContain("db:Status-Abbrev");
  expect(deriveRepositorySetup({ ".delegatus/apt-packages": "postgresql-client\n" }).reason).toBeNull();
  for (const name of ["x; reboot", "$(id)", "Upper", "-oAPT::Update", "a", "with space"]) {
    const refused = deriveRepositorySetup({ ".delegatus/apt-packages": `postgresql-client\n${name}\n`, ".bun-version": "1.4.0" });
    expect(refused.reason, name).toBeNull(); expect(refused.skipped, name).toEqual([".delegatus/apt-packages names an invalid package"]);
    expect(refused.installScript).not.toContain("apt-get");
  }
  const many = Array.from({ length: 33 }, (_, index) => `package-${String(index).padStart(2, "0")}`).join("\n");
  const bounded = deriveRepositorySetup({ ".delegatus/apt-packages": many, ".bun-version": "1.4.0" });
  expect(bounded.reason).toBeNull(); expect(bounded.skipped[0]).toContain("more than 32");
  expect(bounded.installScript).not.toContain("package-");
});

test("lockfiles in subdirectories get their own frozen install, bounded and only when safe", () => {
  const setup = deriveRepositorySetup({ ".bun-version": "1.4.0", "web/bun.lock": "", "apps/admin/bun.lockb": "", "tools/package-lock.json": "" , ".node-version": "22.16.0" });
  expect(setup.reason).toBeNull();
  expect(setup.steps).toEqual(["Node 22.16.0 on the system PATH", "Bun 1.4.0 on the system PATH",
    "bun install --frozen-lockfile (apps/admin)", "npm ci (tools)", "bun install --frozen-lockfile (web)"]);
  expect(setup.installScript).toContain('(cd "web" && bun install --frozen-lockfile)');
  expect(setup.installScript).toContain('(cd "apps/admin" && bun install --frozen-lockfile)');
  // A nested Bun lockfile needs the root Bun pin, like a root one does.
  expect(deriveRepositorySetup({ "web/bun.lock": "", ".node-version": "22.16.0" }).skipped).toEqual(["Repository declares no exact Bun version pin for web"]);
  expect(deriveRepositorySetup({ ".node-version": "22.16.0", "web/pnpm-lock.yaml": "" }).skipped).toEqual(["Repository declares no exact pnpm packageManager pin for web"]);
  expect(deriveRepositorySetup({ ".bun-version": "1.4.0", "web/bun.lock": "", "web/yarn.lock": "" }).skipped).toEqual(["Repository has conflicting package-manager lockfiles in web"]);
  const pnpm = deriveRepositorySetup({ ".node-version": "22.16.0", "package.json": '{"packageManager":"pnpm@10.1.0"}', "web/pnpm-lock.yaml": "" });
  expect(pnpm.reason).toBeNull(); expect(pnpm.installScript).toContain('(cd "web" && pnpm install --frozen-lockfile)');
  for (const unsafe of ["node_modules/pkg/bun.lock", "a b/bun.lock", ".hidden/bun.lock", "$(id)/bun.lock", "a/b/c/bun.lock", "vendor/x/bun.lock", "../bun.lock"]) {
    const ignored = deriveRepositorySetup({ ".bun-version": "1.4.0", [unsafe]: "" });
    expect(ignored.steps, unsafe).toEqual(["Bun 1.4.0 on the system PATH"]);
    expect(ignored.installScript).not.toContain('(cd "');
  }
  const crowded = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`app${index}/bun.lock`, ""]));
  const bounded = deriveRepositorySetup({ ".bun-version": "1.4.0", ...crowded });
  expect(bounded.reason).toBeNull(); expect(bounded.skipped[0]).toContain("more than 8");
  expect(bounded.installScript).toContain('(cd "app7"'); expect(bounded.installScript).not.toContain("app8");
});

test("a repository with only a Rust, Python or package declaration needs no JavaScript pin", () => {
  expect(deriveRepositorySetup({ "Cargo.toml": "", "package.json": "{}" }).reason).toBeNull();
  expect(deriveRepositorySetup({ ".python-version": "3.14" }).reason).toBeNull();
  expect(deriveRepositorySetup({ "package.json": "{}" }).reason).toContain("no exact");
});

test("snapshot reads Rust and Python pins, the package list and nested lockfiles within a bounded number of reads", async () => {
  const calls: string[] = [], sha = (letter: string) => letter.repeat(40);
  const blobs: Record<string, string> = { [sha("b")]: '[toolchain]\nchannel = "1.85.0"\n', [sha("c")]: "3.14\n", [sha("e")]: "postgresql-client\n" };
  const entries = (list: Record<string, unknown>[]) => JSON.stringify({ tree: list, truncated: false });
  const run = (recursive: "ok" | "truncated" | "fails") => readRepositorySetup("sample/project", "main", () => {}, async args => {
    const endpoint = args[1]!; calls.push(endpoint);
    if (endpoint.includes("/commits/")) return JSON.stringify({ sha: sha("a") });
    if (endpoint.includes("/blobs/")) return JSON.stringify({ encoding: "base64", content: Buffer.from(blobs[endpoint.split("/").at(-1)!]!).toString("base64") });
    if (endpoint.endsWith("?recursive=1")) {
      if (recursive === "fails") throw new Error("provider unavailable");
      return JSON.stringify({ truncated: recursive === "truncated", tree: [
        { path: "web/bun.lock", type: "blob", mode: "100644", sha: sha("f"), size: 9 }, { path: "web/src/app/bun.lock", type: "blob", mode: "100644", sha: sha("f"), size: 9 },
        { path: "node_modules/x/bun.lock", type: "blob", mode: "100644", sha: sha("f"), size: 9 }, { path: "svc/uv.lock", type: "blob", mode: "100644", sha: sha("f"), size: 9 },
        { path: "link/bun.lock", type: "blob", mode: "120000", sha: sha("f"), size: 9 }] });
    }
    if (endpoint.endsWith(`/trees/${sha("d")}`)) return entries([{ path: "apt-packages", type: "blob", mode: "100644", sha: sha("e"), size: 18 }, { path: "other", type: "blob", mode: "100644", sha: sha("f"), size: 1 }]);
    return entries([
      { path: "rust-toolchain.toml", type: "blob", mode: "100644", sha: sha("b"), size: 31 }, { path: ".python-version", type: "blob", mode: "100644", sha: sha("c"), size: 5 },
      { path: "Cargo.toml", type: "blob", mode: "100644", sha: sha("f"), size: 99999999 },
      { path: ".delegatus", type: "tree", mode: "040000", sha: sha("d") }, { path: "web", type: "tree", mode: "040000", sha: sha("f") }]);
  });
  const full = await run("ok");
  expect(full).toEqual({ "rust-toolchain.toml": '[toolchain]\nchannel = "1.85.0"\n', ".python-version": "3.14\n", "Cargo.toml": "",
    ".delegatus/apt-packages": "postgresql-client\n", "web/bun.lock": "", "link/bun.lock": "\0" });
  expect(calls).toHaveLength(7);
  expect(deriveRepositorySetup({ ...full, ".bun-version": "1.4.0" }).reason).toBeNull();
  for (const recursive of ["truncated", "fails"] as const) {
    const partial = await run(recursive);
    expect(Object.keys(partial).sort()).toEqual([".delegatus/apt-packages", ".python-version", unavailable.nested, "Cargo.toml", "rust-toolchain.toml"].sort());
  }
});

test("extra declarations that are no readable file are skipped, while a root manifest still refuses the snapshot", async () => {
  const sha = "a".repeat(40);
  const read = (entries: Record<string, unknown>[], directory: unknown = { truncated: false, tree: [] }) => readRepositorySetup("sample/project", "main", () => {}, async args => {
    const endpoint = args[1]!;
    if (endpoint.includes("/commits/")) return JSON.stringify({ sha });
    if (endpoint.includes("/blobs/")) return JSON.stringify({ encoding: "base64", content: Buffer.from("1.4.0").toString("base64") });
    if (endpoint.endsWith("?recursive=1")) return JSON.stringify({ truncated: false, tree: [] });
    if (endpoint.endsWith("d".repeat(40))) return JSON.stringify(directory);
    return JSON.stringify({ truncated: false, tree: [{ path: ".bun-version", type: "blob", mode: "100644", sha, size: 5 }, ...entries] });
  });
  const root = deriveRepositorySetup({ ".bun-version": "1.4.0" }).installScript;
  const symlink = { type: "blob", mode: "120000", sha, size: 5 }, large = { type: "blob", mode: "100644", sha, size: 65537 }, folder = { type: "tree", mode: "040000", sha };
  for (const path of ["rust-toolchain", "rust-toolchain.toml", ".python-version"]) for (const shape of [symlink, large, folder]) {
    // A Cargo root must not fall back to stable beside a pin nobody could read.
    const setup = deriveRepositorySetup(await read([{ path, ...shape }, { path: "Cargo.toml", type: "blob", mode: "100644", sha, size: 9 }].slice(0, path === ".python-version" ? 1 : 2)));
    expect(setup.reason).toBeNull(); expect(setup.skipped, path).toHaveLength(1); expect(setup.installScript).toBe(root);
  }
  for (const shape of [symlink, folder]) {
    const setup = deriveRepositorySetup(await read([{ path: "Cargo.toml", ...shape }]));
    expect(setup.installScript).toBe(root); expect(setup.skipped).toEqual(["Repository Cargo.toml is not a regular file"]);
  }
  const packages = { path: ".delegatus", type: "tree", mode: "040000", sha: "d".repeat(40) };
  const linked = deriveRepositorySetup(await read([packages], { truncated: false, tree: [{ path: "apt-packages", ...symlink }] }));
  expect(linked.skipped).toEqual([".delegatus/apt-packages names an invalid package"]); expect(linked.installScript).toBe(root);
  // An incomplete or malformed directory is unread, unless it shows the list.
  for (const directory of [{ truncated: true, tree: [] }, { truncated: false }, { truncated: true, tree: [{ path: "apt-packages", ...symlink, mode: "100644", sha: "bad" }] }])
    expect(await read([packages], directory)).toEqual({ ".bun-version": "1.4.0", [unavailable.packages]: "" });
  expect(await read([packages], { truncated: true, tree: [{ path: "apt-packages", ...symlink, mode: "100644" }] })).toHaveProperty([".delegatus/apt-packages"]);
  await expect(read([{ path: ".nvmrc", ...symlink }])).rejects.toThrow("invalid setup file");
});

const bun = { ".bun-version": "1.4.0" };
const packageManager = (name: string) => JSON.stringify({ packageManager: name });
const rootSetups: RepositorySetupFiles[] = [{}, bun, { ...bun, "bun.lock": "" }, { ...bun, "package.json": packageManager("bun@1.4.0") }, { ".nvmrc": "v22.16.0", "package-lock.json": "" },
  { ".node-version": "22.16.0", "package.json": packageManager("npm@10.9.0"), "npm-shrinkwrap.json": "" },
  { ...bun, ".node-version": "22.16.0", "package.json": packageManager("pnpm@10.1.0"), "pnpm-lock.yaml": "" },
  { ".node-version": "22.16.0", "package.json": packageManager("yarn@1.22.22"), "yarn.lock": "" }, { ".node-version": "22.16.0", "package.json": packageManager("yarn@4.6.0") },
  { ...bun, ".node-version": "22.16.0", "bun.lockb": "" }];
test("every script the generator writes is read back to the same bytes and the same root setup", () => {
  const extras: RepositorySetupFiles[] = [{}, { "Cargo.toml": "" }, { "rust-toolchain": "nightly-2025-01-30" }, { ".python-version": "3.14.1" }, { ".delegatus/apt-packages": "g++\nlibssl-dev\njq" },
    { "rust-toolchain.toml": rustToml('channel = "1.85"\nprofile = "default"\ncomponents = ["clippy", "rust-src"]\ntargets = ["wasm32-unknown-unknown", "thumbv7em-none-eabihf"]') },
    { "web/bun.lock": "", "apps/admin/package-lock.json": "", "docs/yarn.lock": "", "site/pnpm-lock.yaml": "" }, polyglot];
  let written = 0;
  for (const root of rootSetups) for (const extra of extras) {
    const derived = deriveRepositorySetup({ ...root, ...extra }); if (derived.reason) continue;
    written++;
    const read = readGeneratedSetup(derived.installScript);
    expect(read?.setup.installScript, JSON.stringify([root, extra])).toBe(derived.installScript);
    expect(read?.setup.rootSetup).toBe(derived.rootSetup); expect(read?.setup.extras.map(item => item.lines)).toEqual(derived.extras.map(item => item.lines));
    if (Object.keys(root).length && !extra[".bun-version"]) expect(derived.rootSetup).toBe(deriveRepositorySetup(root).installScript);
    // Any edit under a fresh checksum is no longer the generator's script.
    const lines = derived.installScript.split("\n").slice(2);
    // A dependency install is one whole step: without it the script is another genuine one.
    const step = /^(?:\(cd |(?:bun|npm|pnpm|yarn) (?:install --(?:frozen|immutable)|ci))/;
    for (let index = 0; index < lines.length - 1; index++) for (const edited of [...step.test(lines[index]!) ? [] : [lines.toSpliced(index, 1)], lines.toSpliced(index, 0, "echo operator"), lines.with(index, lines[index] + " ")]) {
      const body = edited.join("\n");
      const back = readGeneratedSetup(`${setupMarker}\n# sha256:${createHash("sha256").update(body).digest("hex")}\n${body}`);
      expect(back, `${index}: ${body}`).toBeNull();
    }
  }
  expect(written).toBeGreaterThan(70);
  for (const script of [undefined, "", "echo operator\n", deriveRepositorySetup(bun).installScript + "\n"]) expect(readGeneratedSetup(script)).toBeNull();
});

test("the largest accepted declarations still fit the persisted script, and read back", () => {
  const long = (letter: string, index: number, size: number) => letter.repeat(size - 2) + String(index).padStart(2, "0");
  const setup = deriveRepositorySetup({ "package.json": packageManager(`yarn@${"1".repeat(59)}.1.1`), ".bun-version": `${"1".repeat(59)}.1.1`, ".node-version": `${"1".repeat(59)}.1.1`,
    ".python-version": "3333.1414.1111", ".delegatus/apt-packages": Array.from({ length: 32 }, (_, index) => long("p", index, 64)).join("\n"),
    "rust-toolchain.toml": rustToml(`channel = "1111.8585.1111"\nprofile = "minimal"\ncomponents = [${Array.from({ length: 16 }, (_, index) => `"${long("c", index, 64)}"`)}]\ntargets = [${Array.from({ length: 16 }, (_, index) => `"${long("t", index, 64)}"`)}]`),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`${long("a", index, 64)}/${long("b", index, 64)}/yarn.lock`, ""])) });
  expect(setup.reason).toBeNull(); expect(setup.skipped).toEqual([]); expect(setup.extras).toHaveLength(11);
  expect(setup.installScript.length).toBeLessThan(20_000);
  expect(readGeneratedSetup(setup.installScript)?.setup.installScript).toBe(setup.installScript);
});

test("a kind that could not be read takes its setup from the first generated script in place, and nothing from any other", () => {
  const all = { ...bun, ...polyglot }, complete = deriveRepositorySetup(all).installScript, alone = deriveRepositorySetup(bun).installScript;
  const unread = { ...bun, ...Object.fromEntries(Object.values(unavailable).map(marker => [marker, ""])) };
  expect(deriveRepositorySetup(unread, complete, alone).installScript).toBe(complete);
  expect(deriveRepositorySetup(unread, "echo operator\n", complete).installScript).toBe(complete);
  for (const places of [[], [undefined], [alone, complete], ["echo operator\n"]]) expect(deriveRepositorySetup(unread, ...places).installScript).toBe(alone);
  // A complete snapshot never looks at the script in place.
  expect(deriveRepositorySetup(bun, complete)).toEqual(deriveRepositorySetup(bun));
  // What was read about a half-read kind, or a Cargo root beside it, does not speak for the kind.
  for (const half of [{ "rust-toolchain": "1.84.0" }, { "Cargo.toml": "" }, { ".tool-versions": "rust 1.84.0\n" }] as RepositorySetupFiles[]) {
    expect(deriveRepositorySetup({ ...bun, ...half, [unavailable.rust]: "" }, complete).installScript).toBe(deriveRepositorySetup({ ...bun, "rust-toolchain.toml": polyglot["rust-toolchain.toml"]! }).installScript);
    expect(deriveRepositorySetup({ ...bun, ...half, [unavailable.rust]: "" }, alone).installScript).toBe(alone);
  }
  // Kept installs still need today's root pins.
  const node = deriveRepositorySetup({ ".node-version": "22.16.0", [unavailable.nested]: "" }, complete);
  expect(node.skipped.join("; ")).toContain("no exact Bun version pin for web"); expect(node.extras).toEqual([]);
});

test("the whole Python and Rust declaration is judged, not its first value", () => {
  const root = deriveRepositorySetup(bun).installScript;
  for (const [files, message] of [
    [{ ".tool-versions": "python 3.12 3.13\n" }, "conflicting Python"], [{ ".tool-versions": "python 3.12\npython 3.13\n" }, "conflicting Python"],
    [{ ".tool-versions": "python 3.12 system\n" }, "no exact Python"], [{ ".tool-versions": "python\n" }, "no exact Python"],
    [{ ".tool-versions": "rust 1.85.0 1.84.0\n" }, "conflicting Rust"], [{ ".tool-versions": "rust 1.85.0 nightly\n" }, "no exact Rust"],
    [{ ".tool-versions": "rust # later\n", "Cargo.toml": "" }, "no exact Rust"],
    [{ "rust-toolchain.toml": rustToml('channel = "1.85.0"\nchannel = "1.84.0"') }, "not valid TOML"],
    [{ "rust-toolchain.toml": rustToml('channel = "1.85.0"') + rustToml('channel = "1.84.0"') }, "not valid TOML"],
    [{ "rust-toolchain.toml": rustToml('channel = "1.84"') + '[ toolchain ]\nchannel = "1.85"\n' }, "not valid TOML"],
    [{ "rust-toolchain.toml": rustToml('components = ["clippy" "rustfmt"]') }, "not valid TOML"], [{ "rust-toolchain.toml": rustToml("components = [,,]") }, "not valid TOML"],
    [{ "rust-toolchain.toml": rustToml('channel = "1.85.0" profile = "default"') }, "not valid TOML"], [{ "rust-toolchain.toml": rustToml('channel = "1.85.0"') + "[other]\nx =\n" }, "not valid TOML"],
    [{ "rust-toolchain.toml": `toolchain.channel = "1.84"\n${rustToml('channel = "1.85"')}` }, "not valid TOML"],
    [{ "rust-toolchain.toml": rustToml(`x = ${"[".repeat(60_000)}`) }, "not valid TOML"],
    [{ "rust-toolchain.toml": '[[toolchain]]\nchannel = "1.85.0"\n' }, "no [toolchain] table"], [{ "rust-toolchain": rustToml('components = ["clippy" "rustfmt"]') }, "no exact Rust"],
    [{ "rust-toolchain.toml": rustToml("channel = 1.85") }, "no exact Rust"], [{ "rust-toolchain.toml": rustToml('channel = "1.85.0"\n[toolchain.extra]\nx = 1') }, "key that is not supported"],
    [{ "rust-toolchain.toml": rustToml('channel = "1.85.0"\n__proto__ = "x"') }, "key that is not supported"], [{ "rust-toolchain.toml": rustToml("components = [1]") }, "unsupported components"],
    [{ "rust-toolchain.toml": rustToml('channel = ["1.85.0"]') }, "no exact Rust"], [{ "rust-toolchain.toml": rustToml('components = "clippy"') }, "unsupported components"],
    [{ "rust-toolchain.toml": rustToml('channel = "1.85.0"\ncomponents = ["--help"]') }, "unsupported components"],
    [{ "rust-toolchain.toml": rustToml('channel = "1.85.0"\nchanel = "1.84.0"') }, "key that is not supported"],
    [{ "rust-toolchain.toml": rustToml(`channel = "1.85.0"\ncomponents = [${"# ".repeat(30_000)}`) }, "not valid TOML"],
    [{ ".delegatus/apt-packages": "bash-\n" }, "invalid package"],
  ] as [RepositorySetupFiles, string][]) {
    const setup = deriveRepositorySetup({ ...bun, ...files });
    expect(setup.reason, message).toBeNull(); expect(setup.skipped.join("; "), JSON.stringify(files).slice(0, 200)).toContain(message); expect(setup.installScript).toBe(root);
  }
  for (const text of ["python 3.12 # pinned\n", "python 3.12\npython 3.12\n"]) expect(deriveRepositorySetup({ ".tool-versions": text }).steps).toEqual(["Python 3.12 on the system PATH"]);
  const commented = deriveRepositorySetup({ "rust-toolchain.toml": "# why\n[toolchain] \n# pin\nchannel = '1.85.0' # exact\n\ncomponents = [\n  \"clippy\", # \"rustfmt\",\n  'rust-src',\n]\n[other]\nx = 1\n" });
  for (const text of ['["toolchain"]\n"channel" = "1.85.0"\n', 'toolchain = { channel = "1.85.0" }\n']) for (const file of ["rust-toolchain.toml", "rust-toolchain"])
    expect(deriveRepositorySetup({ [file]: text })).toMatchObject({ reason: null, skipped: [], steps: ["Rust 1.85.0 on the system PATH"] });
  expect(commented.skipped).toEqual([]); expect(commented.steps).toEqual(["Rust 1.85.0 with clippy, rust-src on the system PATH"]);
});

test("a malformed root listing keeps the root setup and leaves every additional kind unread, unless a name is missing", async () => {
  const sha = "a".repeat(40), pin = { path: ".bun-version", type: "blob", mode: "100644", sha, size: 5 };
  const read = (tree: unknown[], content = Buffer.from("1.4.0").toString("base64")) => readRepositorySetup("sample/project", "main", () => {}, async args =>
    JSON.stringify(args[1]!.includes("/commits/") ? { sha } : args[1]!.includes("/blobs/") ? { encoding: "base64", content } : { truncated: false, tree }));
  const unread = Object.fromEntries(Object.values(unavailable).map(marker => [marker, ""]));
  expect(await read([pin, { path: ".python-version", type: "blob", sha, size: 5 }])).toEqual({ ".bun-version": "1.4.0", ...unread });
  await expect(read([pin, { type: "blob", mode: "100644", sha, size: 5 }])).rejects.toThrow("snapshot incomplete");
  // The provider wraps Base64 in lines; a root file that arrives damaged fails the snapshot like any failed root read.
  expect(await read([pin], "MS40\nLjA=\n")).toEqual({ ".bun-version": "1.4.0" });
  for (const content of ["MS40LjA", "MS40LjA=*", "MS40", "", "MS40LjAK"]) await expect(read([pin], content), content).rejects.toThrow("invalid setup file");
});

test("a lost authority stops the nested lockfile listing instead of being treated as an unavailable listing", async () => {
  let calls = 0;
  const guard = () => { if (calls >= 3) throw new Error("authority changed"); };
  await expect(readRepositorySetup("sample/project", "main", guard, async () => {
    calls++;
    if (calls === 1) return JSON.stringify({ sha: "a".repeat(40) });
    return JSON.stringify({ truncated: false, tree: [{ path: "web", type: "tree", mode: "040000", sha: "f".repeat(40) }] });
  })).rejects.toThrow("authority changed");
});

type Rehearsal = { rust?: string; python?: string; package?: boolean; uv?: boolean };
function rehearse(files: RepositorySetupFiles, options: Rehearsal = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-setup-polyglot-")); roots.push(root);
  const prefix = path.join(root, "system"), bin = path.join(prefix, "bin"), tools = path.join(root, "tools"), log = path.join(root, "calls.log");
  for (const directory of [bin, tools, path.join(root, "home"), path.join(root, "web")]) fs.mkdirSync(directory, { recursive: true });
  const write = (file: string, body: string) => fs.writeFileSync(file, "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o755 });
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const note = (text: string) => `echo "${text}" >> ${quote(log)}`;
  const python = path.join(root, "python-exe"), distribution = path.join(root, "bun-distribution"), rustupInit = path.join(root, "rustup-init");
  write(python, `echo 'Python ${options.python ?? "3.14.2"}'`);
  write(distribution, `case "$1" in --version) echo 1.4.0 ;; install) ${note('bun $* in $PWD')} ;; esac`);
  write(rustupInit, `${note("rustup-init $*")}
mkdir -p "$RUSTUP_HOME/toolchains/fake/bin" "$CARGO_HOME/bin"
for tool in rustc cargo rustfmt; do
  printf '#!/bin/sh\\ncase "$0" in *rustc) echo "rustc ${options.rust ?? "1.85.0"} (abc 2025-02-17)" ;; *cargo) echo "cargo 1.85.0" ;; *) echo "$0 1.0" ;; esac\\n' > "$RUSTUP_HOME/toolchains/fake/bin/$tool"
  chmod 0755 "$RUSTUP_HOME/toolchains/fake/bin/$tool"
done
printf '#!/bin/sh\\ntest "$1 $2" = "which rustc"\\necho "%s/toolchains/fake/bin/rustc"\\n' "$RUSTUP_HOME" > "$CARGO_HOME/bin/rustup"
chmod 0755 "$CARGO_HOME/bin/rustup"`);
  write(path.join(bin, "uname"), "echo x86_64");
  write(path.join(bin, "cc"), "exit 0");
  write(path.join(bin, "git"), `test "$1 $2" = 'rev-parse --show-toplevel'; printf '%s\\n' ${quote(root)}`);
  write(path.join(bin, "curl"), `case "$2" in https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init) cp ${quote(rustupInit)} "$4" ;;
  https://github.com/oven-sh/bun/*) touch "$4" ;; *) echo "unexpected download $2" >&2; exit 1 ;; esac`);
  write(path.join(bin, "unzip"), `mkdir -p "$4/bun-linux-x64-baseline"; cp ${quote(distribution)} "$4/bun-linux-x64-baseline/bun"`);
  write(path.join(bin, "apt-get"), note("apt-get $*"));
  write(path.join(bin, "dpkg-query"), `printf '%s' ${options.package === false ? "'un '" : "'ii '"}`);
  if (options.uv !== false) write(path.join(tools, "uv"), `${note("uv $*")}
case "$1 $2" in "python install") ;; "python find") printf '%s\\n' ${quote(python)} ;; *) exit 1 ;; esac`);
  const setup = deriveRepositorySetup(files);
  expect(setup.reason).toBeNull();
  const script = path.join(root, "setup.sh");
  fs.writeFileSync(script, setup.installScript.replaceAll("/usr/local", prefix));
  const result = spawnSync("/bin/bash", [script], { cwd: root, encoding: "utf8", env: { NODE_ENV: "test", HOME: path.join(root, "home"), PATH: `${tools}:/usr/bin:/bin`, TMPDIR: root } });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  return { result, calls, bin, prefix };
}

const polyglot: RepositorySetupFiles = { "rust-toolchain.toml": rustToml('channel = "1.85.0"\ncomponents = ["clippy", "rustfmt"]'), ".python-version": "3.14\n",
  ".delegatus/apt-packages": "postgresql-client\n", ".bun-version": "1.4.0", "web/bun.lock": "" };
test("generated polyglot setup executes against fake distributions and leaves every tool on a fresh PATH", () => {
  const { result, calls, bin } = rehearse(polyglot);
  expect(result.status, result.stderr).toBe(0);
  expect(calls).toContain("apt-get install -y -qq --no-install-recommends postgresql-client");
  expect(calls).toContain("rustup-init -y --no-modify-path --profile minimal --default-toolchain 1.85.0 -c clippy -c rustfmt");
  expect(calls).toContain("uv python install 3.14");
  expect(calls).toMatch(/bun install --frozen-lockfile in .*\/web$/m);
  const fresh = (command: string) => spawnSync("/usr/bin/env", ["-i", `PATH=${bin}:/usr/bin:/bin`, "sh", "-c", command], { encoding: "utf8" });
  expect(fresh("rustc --version").stdout).toBe("rustc 1.85.0 (abc 2025-02-17)\n");
  expect(fresh("cargo --version").stdout).toBe("cargo 1.85.0\n");
  for (const name of ["python", "python3", "python3.14"]) expect(fresh(`${name} --version`).stdout).toBe("Python 3.14.2\n");
});

for (const [broken, options, message] of [["Rust version", { rust: "1.84.1" }, "Rust version mismatch"], ["Python version", { python: "3.12.3" }, "Python version mismatch"],
  ["package", { package: false }, "was not installed"], ["uv", { uv: false }, "uv is required"]] as const)
  test(`generated polyglot setup fails the approval when the ${broken} is wrong`, () => {
    const { result } = rehearse(polyglot, options);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
