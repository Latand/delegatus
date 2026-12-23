import os from "node:os";
import { createHash } from "node:crypto";
import { githubRunner, type GithubRunner } from "@/lib/monitor/githubEvidence";

export type RepositorySetupFiles = Record<string, string>;
const manifests = new Set(["package.json", "Dockerfile", ".bun-version", ".node-version", ".nvmrc", ".tool-versions"]);
/** Declarations beside the root setup. One that cannot be used is skipped and
 * reported; it never refuses an environment the root setup makes ready. */
const extraManifests = new Set(["rust-toolchain.toml", "rust-toolchain", ".python-version"]);
const locks = new Set(["bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"]);
/** Files whose presence alone matters; their bodies are never read. */
const markers = new Set(["Cargo.toml"]);
/** Distribution packages the repository asks for, one Debian name per line. */
export const packageListFile = ".delegatus/apt-packages";
/** Snapshot marker: the nested lockfiles are unknown, as opposed to none. */
export const nestedListingUnavailable = "?nested-lockfiles";
/** Stands for an extra declaration that is no regular file of a readable size. */
const unreadable = "\0";
const maxNestedLockfiles = 8, maxPackages = 32;
const directoryName = /^[A-Za-z0-9_@][A-Za-z0-9_.@-]{0,63}$/;
// Directories whose lockfiles belong to somebody else's tree or to test data.
const nestedSkip = new Set(["node_modules", "vendor", "third_party", "target", "dist", "build", "fixtures", "testdata", "__fixtures__"]);
/** A lockfile one or two directories below the root, or null. Anything else is out of bounds. */
function nestedLockfile(entry: { path?: unknown; type?: unknown; mode?: unknown }): string | null {
  if (typeof entry.path !== "string" || entry.type !== "blob" || !["100644", "100755"].includes(String(entry.mode))) return null;
  const parts = entry.path.split("/");
  if (parts.length < 2 || parts.length > 3 || !locks.has(parts.at(-1)!)) return null;
  return parts.slice(0, -1).every(part => directoryName.test(part) && !nestedSkip.has(part.toLowerCase())) ? entry.path : null;
}
const exact = (value: unknown) => typeof value === "string" && value.length <= 64 ? /^(?:v|=)?(\d+\.\d+\.\d+)$/.exec(value.trim())?.[1] : undefined;
/** Read the complete delimiter word, removing shell quotes and escapes without
 * expanding repository text. An incomplete word makes the remaining file opaque. */
function dockerHeredocs(instruction: string): { stripTabs: boolean; delimiter: string }[] | null {
  const result: { stripTabs: boolean; delimiter: string }[] = [];
  for (let index = 0; index < instruction.length; index++) {
    if (instruction.slice(index, index + 2) !== "<<") continue;
    index += 2;
    const stripTabs = instruction[index] === "-";
    if (stripTabs) index++;
    while (/\s/.test(instruction[index] ?? "") && index < instruction.length) index++;
    let delimiter = "", quote = "", started = false;
    for (; index < instruction.length; index++) {
      const char = instruction[index]!;
      if (!quote && /\s/.test(char)) break;
      // Shell operators and expansions have context-dependent semantics. Keep
      // the rest opaque rather than risk terminating a payload too early.
      if (!quote && /[;|&<>]/.test(char) || quote !== "'" && /[$`]/.test(char)) return null;
      started = true;
      if (char === quote) { quote = ""; continue; }
      if (!quote && (char === "'" || char === '"')) { quote = char; continue; }
      if (char === "\\" && quote !== "'") {
        const next = instruction[index + 1];
        if (next === undefined) return null;
        // In double quotes only these characters lose their escape.
        if (!quote || /[$`"\\]/.test(next)) { delimiter += next; index++; continue; }
      }
      delimiter += char;
    }
    if (!started || quote) return null;
    result.push({ stripTabs, delimiter });
    index--;
  }
  return result;
}
/** Return executable Docker instructions while skipping each declared heredoc
 * body. Docker treats those lines as file/script content, even when they look
 * like FROM or RUN instructions. */
function dockerInstructions(source: string): string[] {
  const lines = source.split(/\r?\n/), instructions: string[] = [];
  let escape = "\\", instruction = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!instruction) {
      const directive = /^\s*#\s*escape=(\\|`)\s*$/i.exec(line);
      if (directive) escape = directive[1]!;
      if (!line.trim() || /^\s*#/.test(line)) continue;
    }
    instruction += `${instruction ? " " : ""}${line.trimEnd()}`;
    let end = instruction.length;
    while (end > 0 && /\s/.test(instruction[end - 1]!)) end--;
    if (end > 0 && instruction[end - 1] === escape) {
      instruction = instruction.slice(0, end - 1);
      continue;
    }
    const current = instruction;
    instructions.push(current);
    instruction = "";
    const heredocs = dockerHeredocs(current);
    if (!heredocs) return instructions;
    for (const heredoc of heredocs) {
      let closed = false;
      while (++index < lines.length) {
        const bodyLine = lines[index]!;
        const candidate = heredoc.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine;
        if (candidate === heredoc.delimiter) { closed = true; break; }
      }
      if (!closed) return instructions;
    }
  }
  if (instruction) instructions.push(instruction);
  return instructions;
}
function boundedReasons(issues: string[]): string | null {
  const unique = [...new Set(issues)];
  if (!unique.length) return null;
  const limit = 1800, omitted = "; additional setup issues omitted";
  let result = "";
  for (const issue of unique) {
    const next = result ? `${result}; ${issue}` : issue;
    if (next.length > limit) return `${result.slice(0, Math.max(0, limit - omitted.length))}${omitted}`;
    result = next;
  }
  return result;
}
function dockerVersion(tool: "bun" | "node", tag: string): string | undefined {
  const match = /^(\d+\.\d+\.\d+)(?:-(.+))?$/.exec(tag);
  if (!match) return undefined;
  const suffix = match[2];
  if (!suffix) return match[1];
  const distribution = tool === "node"
    ? /^(?:alpine(?:\d+(?:\.\d+)?)?|slim|(?:slim-)?(?:bookworm|bullseye|trixie)(?:-slim)?)$/
    : /^(?:alpine|slim|debian)$/;
  return distribution.test(suffix) ? match[1] : undefined;
}
export const setupMarker = "# Delegatus repository setup v1";
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
export function generatedRepositorySetup(script: string): boolean {
  const [marker, checksum, ...body] = script.split("\n");
  return marker === setupMarker && checksum === `# sha256:${hash(body.join("\n"))}`;
}
// Every step beyond the root setup sits between these two lines, so the root
// setup can be read back out of a generated script.
const extraBegin = "# Additional setup", extraEnd = "# End of additional setup";
function rootSetup(script: string): string {
  let extra = false;
  return script.split("\n").slice(2).filter(line => {
    if (line === extraBegin) extra = true;
    const root = !extra;
    if (line === extraEnd) extra = false;
    return root;
  }).join("\n");
}
/** An intact generated script that runs exactly the root setup of `derived`,
 * whatever additional steps either of them has. */
export function carriesRootSetup(script: string, derived: string): boolean {
  return generatedRepositorySetup(script) && rootSetup(script) === rootSetup(derived);
}
/** While the nested listing is unavailable, the lockfiles behind the script
 * already in place stand in for it. Only paths and families are taken from the
 * script; derivation checks and renders them like listed ones. */
export function retainNestedLockfiles(files: RepositorySetupFiles, script: string | undefined): RepositorySetupFiles {
  if (!Object.hasOwn(files, nestedListingUnavailable) || !script || !generatedRepositorySetup(script)) return files;
  const lockfile = { bun: "bun.lock", npm: "package-lock.json", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock" };
  const retained = [...script.matchAll(/^\(cd "([^"\n]+)" && (bun|npm|pnpm|yarn) /gm)]
    .map(match => [`${match[1]}/${lockfile[match[2] as keyof typeof lockfile]}`, ""]);
  return { ...files, ...Object.fromEntries(retained) };
}

/** Read one immutable snapshot. Lockfiles need only presence, never their bodies.
 * No repository text is executed on the preparing machine. */
export async function readRepositorySetup(repository: string, ref: string, guard: () => void,
  run?: GithubRunner): Promise<RepositorySetupFiles> {
  const deadline = Date.now() + 20_000;
  const read = async (endpoint: string) => {
    guard(); const remaining = deadline - Date.now(); if (remaining <= 0) throw new Error("repository snapshot deadline exceeded");
    const value = JSON.parse(await (run ?? githubRunner(os.tmpdir(), remaining))(["api", endpoint]));
    guard(); if (Date.now() >= deadline) throw new Error("repository snapshot deadline exceeded"); return value;
  };
  const commit = await read(`repos/${repository}/commits/${encodeURIComponent(ref)}`);
  if (!/^[a-f0-9]{40}$/.test(commit.sha)) throw new Error("repository snapshot unavailable");
  const tree = await read(`repos/${repository}/git/trees/${commit.sha}`);
  if (tree.truncated || !Array.isArray(tree.tree) || tree.tree.length > 2000) throw new Error("repository snapshot incomplete");
  const files: RepositorySetupFiles = {};
  const blobText = async (entry: Record<string, unknown>) => {
    if (entry.type !== "blob" || !["100644", "100755"].includes(String(entry.mode)) || !/^[a-f0-9]{40}$/.test(String(entry.sha))) throw new Error("invalid setup file");
    if (!Number.isSafeInteger(entry.size) || Number(entry.size) > 65536) throw new Error("setup file too large");
    const blob = await read(`repos/${repository}/git/blobs/${entry.sha}`);
    if (blob.encoding !== "base64" || typeof blob.content !== "string" || blob.content.length > 100000) throw new Error("invalid setup file");
    return Buffer.from(blob.content, "base64").toString("utf8");
  };
  const regular = (entry: Record<string, unknown>) => entry.type === "blob" && ["100644", "100755"].includes(String(entry.mode)) && /^[a-f0-9]{40}$/.test(String(entry.sha));
  // A malformed extra declaration is recorded as such; a failed request still
  // fails the snapshot, which is retried, because its content is unknown.
  const extraText = async (entry: Record<string, unknown>) =>
    regular(entry) && Number.isSafeInteger(entry.size) && Number(entry.size) <= 65536 ? blobText(entry) : unreadable;
  const [packageDirectory, packageFile] = packageListFile.split("/") as [string, string];
  for (const entry of tree.tree) {
    if (extraManifests.has(entry.path)) { files[entry.path] = await extraText(entry); continue; }
    if (entry.path === packageDirectory && entry.type === "tree") {
      if (!/^[a-f0-9]{40}$/.test(entry.sha)) { files[packageListFile] = unreadable; continue; }
      const directory = await read(`repos/${repository}/git/trees/${entry.sha}`);
      const list = Array.isArray(directory.tree) ? directory.tree.find((item: Record<string, unknown>) => item.path === packageFile) : undefined;
      if (list) files[packageListFile] = await extraText(list);
      else if (directory.truncated || !Array.isArray(directory.tree)) files[packageListFile] = unreadable;
      continue;
    }
    if (markers.has(entry.path)) { if (regular(entry)) files[entry.path] = ""; continue; }
    if (!manifests.has(entry.path) && !locks.has(entry.path)) continue;
    if (!regular(entry)) throw new Error("invalid setup file");
    files[entry.path] = locks.has(entry.path) ? "" : await blobText(entry);
  }
  // Nested lockfiles are bounded: one recursive listing, only when the root has
  // directories. A failed or incomplete one says nothing about what exists.
  if (tree.tree.some((entry: Record<string, unknown>) => entry.type === "tree")) {
    try {
      const all = await read(`repos/${repository}/git/trees/${commit.sha}?recursive=1`);
      if (all.truncated || !Array.isArray(all.tree)) throw new Error("repository listing incomplete");
      let found = 0;
      for (const entry of all.tree) {
        const nested = nestedLockfile(entry);
        if (nested && ++found <= 64) files[nested] = "";
      }
    } catch { guard(); files[nestedListingUnavailable] = ""; }
  }
  return files;
}

function nestedCommand(family: "bun" | "npm" | "pnpm" | "yarn", managerVersion?: string): string {
  return family === "bun" ? "bun install --frozen-lockfile" : family === "npm" ? "npm ci" : family === "yarn" && managerVersion?.startsWith("1.") ? "yarn install --frozen-lockfile" : family === "yarn" ? "yarn install --immutable" : "pnpm install --frozen-lockfile";
}
type RustSpec = { channel?: string; profile: "minimal" | "default"; components: string[]; targets: string[] };
const rustChannel = (value: string) => /^(?:stable|\d+\.\d+(?:\.\d+)?|nightly-\d{4}-\d{2}-\d{2})$/.test(value) ? value : undefined;
const pythonVersion = (value: string) => /^\d+\.\d+(?:\.\d+)?$/.test(value) ? value : undefined;
/** Read the toolchain a rust-toolchain file names. Every value that reaches the
 * script is an allowlisted word; repository text is never interpolated. */
function rustSpec(text: string, toml: boolean, issues: string[]): RustSpec {
  const spec: RustSpec = { profile: "minimal", components: [], targets: [] };
  const lines = text.split(/\r?\n/);
  if (!toml && !lines.some(line => /^\s*\[toolchain\]\s*$/.test(line))) {
    const named = lines.map(line => line.trim()).filter(line => line && !line.startsWith("#"));
    const channel = named.length === 1 ? rustChannel(named[0]!) : undefined;
    if (channel) spec.channel = channel; else issues.push("Repository rust-toolchain declares no exact Rust channel");
    return spec;
  }
  const start = lines.findIndex(line => /^\s*\[toolchain\]\s*$/.test(line));
  if (start < 0) { issues.push("Repository rust-toolchain.toml has no [toolchain] table"); return spec; }
  const rest = lines.slice(start + 1), end = rest.findIndex(line => /^\s*\[/.test(line));
  const section = (end < 0 ? rest : rest.slice(0, end)).join("\n");
  if (/^\s*path\s*=/m.test(section)) issues.push("Repository rust-toolchain.toml selects a toolchain by path, which cannot be reproduced");
  const text1 = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*(["'])([^"'\\n]*)\\1\\s*(?:#.*)?$`, "m").exec(section)?.[2];
  const array = (key: string) => {
    const body = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, "m").exec(section)?.[1];
    if (body === undefined) return [];
    const values = [...body.matchAll(/(["'])([^"'\n]*)\1/g)].map(match => match[2]!);
    if (values.length > 16 || values.some(value => !/^[A-Za-z0-9_.-]{1,64}$/.test(value))) issues.push(`Repository rust-toolchain.toml has an unsupported ${key} list`);
    return values.filter(value => /^[A-Za-z0-9_.-]{1,64}$/.test(value)).slice(0, 16);
  };
  const channel = text1("channel");
  if (channel !== undefined) {
    const exactChannel = rustChannel(channel);
    if (exactChannel) spec.channel = exactChannel; else issues.push("Repository declares no exact Rust channel pin");
  }
  const profile = text1("profile");
  if (profile === "minimal" || profile === "default") spec.profile = profile;
  else if (profile !== undefined) issues.push("Repository rust-toolchain.toml names an unsupported profile");
  spec.components = array("components"); spec.targets = array("targets");
  return spec;
}
/** The shell test that proves the installed compiler is the pinned channel. */
function rustVersionPattern(channel: string): string {
  if (channel === "stable") return '"rustc "*';
  if (channel.startsWith("nightly-")) return '"rustc "*"-nightly"*';
  return /^\d+\.\d+\.\d+$/.test(channel) ? `"rustc ${channel} "*` : `"rustc ${channel}."*`;
}

export interface RepositorySetup {
  installScript: string;
  /** Why the root setup cannot be used, or null. */
  reason: string | null;
  steps: string[];
  /** The steps beyond the root setup, each with the script lines it adds. */
  extras: { step: string; lines: string }[];
  /** Extra declarations left out of the script, and why. */
  skipped: string[];
}
export function deriveRepositorySetup(files: RepositorySetupFiles): RepositorySetup {
  const pins = { bun: new Set<string>(), node: new Set<string>() };
  const needed = new Set<"bun" | "node">();
  const issues: string[] = [], rustIssues: string[] = [], pythonIssues: string[] = [], skipped: string[] = [];
  const add = (tool: "bun" | "node", value: unknown) => { if (value !== undefined) needed.add(tool); const pin = exact(value); if (pin) pins[tool].add(pin); };
  let pkg: Record<string, unknown> = {};
  try { pkg = JSON.parse(files["package.json"] ?? "{}"); if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error(); }
  catch { return { installScript: "", reason: "Repository package.json is invalid; setup cannot be derived", steps: [], extras: [], skipped: [] }; }
  const engines = pkg.engines as Record<string, unknown> | undefined;
  const volta = pkg.volta as Record<string, unknown> | undefined;
  for (const tool of ["bun", "node"] as const) { add(tool, engines?.[tool]); add(tool, volta?.[tool]); }
  add("bun", files[".bun-version"]); add("node", files[".node-version"]); add("node", files[".nvmrc"]);
  const python = new Set<string>(), rustChannels = new Set<string>();
  let rustNeeded = Object.hasOwn(files, "Cargo.toml");
  for (const line of (files[".tool-versions"] ?? "").split(/\r?\n/)) {
    const match = /^\s*(bun|nodejs|python|rust)\s+(\S+)/.exec(line); if (!match) continue;
    if (match[1] === "python") {
      const pin = pythonVersion(match[2]!);
      if (pin) python.add(pin); else pythonIssues.push("Repository declares no exact Python version pin");
    } else if (match[1] === "rust") {
      rustNeeded = true; const pin = rustChannel(match[2]!);
      if (pin) rustChannels.add(pin); else rustIssues.push("Repository declares no exact Rust channel pin");
    } else add(match[1] === "bun" ? "bun" : "node", match[2]);
  }
  if (files[".python-version"] !== undefined) {
    const named = files[".python-version"].split(/\r?\n/).map(line => line.replace(/#.*/, "").trim()).filter(Boolean);
    const pin = named.length === 1 ? pythonVersion(named[0]!) : undefined;
    if (pin) python.add(pin);
    else pythonIssues.push(files[".python-version"] === unreadable ? "Repository .python-version is not a readable file" : named.length > 1 ? "Repository .python-version names more than one Python version" : "Repository declares no exact Python version pin");
  }
  const rustFiles = ["rust-toolchain.toml", "rust-toolchain"].filter(file => files[file] !== undefined);
  const rustSpecs = rustFiles.map(file => rustSpec(files[file]!, file.endsWith(".toml"), rustIssues));
  if (rustFiles.length) rustNeeded = true;
  if (rustSpecs.length > 1 && JSON.stringify(rustSpecs[0]) !== JSON.stringify(rustSpecs[1])) rustIssues.push("Repository has conflicting rust-toolchain and rust-toolchain.toml files");
  const rust = rustSpecs[0] ?? { profile: "minimal" as const, components: [], targets: [] };
  if (rust.channel) rustChannels.add(rust.channel);
  if (rustChannels.size > 1) rustIssues.push("Repository declares conflicting Rust channel pins");
  if (python.size > 1) pythonIssues.push("Repository declares conflicting Python version pins");
  const packages: string[] = [], packageIssues: string[] = [];
  if (files[packageListFile] !== undefined) {
    for (const line of files[packageListFile].split(/\r?\n/)) {
      const name = line.replace(/#.*/, "").trim(); if (!name) continue;
      if (/^[a-z0-9][a-z0-9+.-]{1,63}$/.test(name)) { if (!packages.includes(name)) packages.push(name); }
      else packageIssues.push(`${packageListFile} names an invalid package`);
    }
    if (packages.length > maxPackages) packageIssues.push(`${packageListFile} names more than ${maxPackages} packages`);
    packages.sort();
  }
  // A declaration that is only partly usable is left out whole.
  const installRust = rustNeeded && !rustIssues.length, installPython = python.size === 1 && !pythonIssues.length;
  const installPackages = packages.length > 0 && !packageIssues.length;
  skipped.push(...packageIssues, ...rustIssues, ...pythonIssues);
  const docker = dockerInstructions(files.Dockerfile ?? "");
  for (const instruction of docker) {
    const match = /^\s*FROM\s+(?:--platform=\S+\s+)?(node|oven\/bun):([^\s@]+)/i.exec(instruction);
    if (!match) continue;
    const tool = match[1]!.toLowerCase() === "node" ? "node" : "bun";
    const version = dockerVersion(tool, match[2]!);
    if (!version) issues.push("Dockerfile contains an unsupported or ambiguous runtime image tag");
    add(tool, version ?? match[2]);
  }
  for (const instruction of docker) {
    const match = /^\s*RUN\s+npm\s+(?:install|i)\s+(?:--global|-g)\s+bun@(\d+\.\d+\.\d+)(?=\s|$)/i.exec(instruction);
    if (match) add("bun", match[1]);
  }
  const managerMatch = typeof pkg.packageManager === "string" && pkg.packageManager.length <= 256
    ? /^(bun|npm|pnpm|yarn)@(\d+\.\d+\.\d+)(?:\+sha\d+\.[a-f0-9]+)?$/.exec(pkg.packageManager) : null;
  const manager = managerMatch && exact(managerMatch[2]) ? managerMatch : null;
  if (manager?.[1] === "bun") add("bun", manager[2]);
  else if (manager) needed.add("node");
  const presentLocks = [...locks].filter(file => Object.hasOwn(files, file));
  if (presentLocks.some(file => file.startsWith("bun.lock"))) needed.add("bun");
  if (presentLocks.some(file => !file.startsWith("bun.lock"))) needed.add("node");
  // Lockfiles in subdirectories, each with its own frozen install.
  const nested = new Map<string, Set<"bun" | "npm" | "pnpm" | "yarn">>();
  const familyOf = (file: string) => file.startsWith("bun.lock") ? "bun" as const : file === "pnpm-lock.yaml" ? "pnpm" as const : file === "yarn.lock" ? "yarn" as const : "npm" as const;
  for (const file of Object.keys(files)) {
    const cut = file.lastIndexOf("/");
    if (cut < 0 || !locks.has(file.slice(cut + 1)) || !nestedLockfile({ path: file, type: "blob", mode: "100644" })) continue;
    const directory = file.slice(0, cut), families = nested.get(directory) ?? new Set();
    families.add(familyOf(file.slice(cut + 1))); nested.set(directory, families);
  }
  if (nested.size > maxNestedLockfiles) skipped.push(`Repository has lockfiles in more than ${maxNestedLockfiles} subdirectories; only the first ${maxNestedLockfiles} are installed`);
  const nestedInstalls: { directory: string; family: "bun" | "npm" | "pnpm" | "yarn" }[] = [];
  for (const [directory, families] of [...nested].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).slice(0, maxNestedLockfiles)) {
    if (families.size > 1) { skipped.push(`Repository has conflicting package-manager lockfiles in ${directory}`); continue; }
    const family = [...families][0]!;
    const tool = family === "bun" ? "bun" : "node";
    if (pins[tool].size !== 1) { skipped.push(`Repository declares no exact ${tool === "bun" ? "Bun" : "Node"} version pin for ${directory}`); continue; }
    if ((family === "pnpm" || family === "yarn") && manager?.[1] !== family) { skipped.push(`Repository declares no exact ${family} packageManager pin for ${directory}`); continue; }
    nestedInstalls.push({ directory, family });
  }
  if (Object.hasOwn(files, nestedListingUnavailable)) skipped.push("Lockfiles in subdirectories could not be listed; the nested installs already in place are kept");
  if (pkg.packageManager !== undefined && !manager) issues.push("Repository declares no supported exact packageManager version pin");
  if (!needed.size && !installRust && !installPython && !installPackages) issues.push("Repository declares no exact Bun, Node, Rust or Python toolchain pin");
  for (const tool of needed) {
    if (!pins[tool].size) issues.push(`Repository declares no exact ${tool === "bun" ? "Bun" : "Node"} version pin`);
    if (pins[tool].size > 1) issues.push(`Repository declares conflicting ${tool === "bun" ? "Bun" : "Node"} version pins`);
  }
  const steps: string[] = [];
  const extras: RepositorySetup["extras"] = [];
  // uv may live outside the system PATH the rest of the script runs on.
  const lines = ["set -eu", ...installPython ? [extraBegin, 'uv_bin=$(command -v uv || true)', extraEnd] : [], "export PATH=/usr/local/bin:/usr/bin:/bin", "setup_tmp=$(mktemp -d)", "trap 'rm -rf \"$setup_tmp\"' EXIT", "cd \"$(git rev-parse --show-toplevel)\""];
  const extra = (step: string, ...body: string[]) => {
    steps.push(step); extras.push({ step, lines: body.join("\n") });
    lines.push(extraBegin, ...body, extraEnd);
  };
  if (installPackages) {
    const list = packages.join(" ");
    extra(`System packages: ${list}`, "export DEBIAN_FRONTEND=noninteractive", "apt-get update -qq", `apt-get install -y -qq --no-install-recommends ${list}`,
      `for apt_package in ${list}; do test "$(dpkg-query -W -f='\${db:Status-Abbrev}' "$apt_package" 2>/dev/null)" = "ii " || { echo "Package $apt_package was not installed" >&2; exit 1; }; done`);
  }
  if (pins.node.size === 1) {
    const version = [...pins.node][0]!; steps.push(`Node ${version} on the system PATH`);
    lines.push('case "$(uname -m)" in x86_64) node_arch=x64 ;; aarch64|arm64) node_arch=arm64 ;; *) echo "Unsupported Node architecture" >&2; exit 1 ;; esac',
      `curl -fsSL "https://nodejs.org/dist/v${version}/node-v${version}-linux-$node_arch.tar.xz" -o "$setup_tmp/node.tar.xz"`,
      'tar -xJf "$setup_tmp/node.tar.xz" -C /usr/local --strip-components=1',
      `test "$(env -i PATH=/usr/local/bin:/usr/bin:/bin node --version)" = "v${version}"`);
  }
  if (pins.bun.size === 1) {
    const version = [...pins.bun][0]!; steps.push(`Bun ${version} on the system PATH`);
    lines.push('case "$(uname -m)" in x86_64) bun_arch=x64-baseline ;; aarch64|arm64) bun_arch=aarch64 ;; *) echo "Unsupported Bun architecture" >&2; exit 1 ;; esac',
      `curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-$bun_arch.zip" -o "$setup_tmp/bun.zip"`,
      'unzip -q "$setup_tmp/bun.zip" -d "$setup_tmp"',
      'install -m 0755 "$setup_tmp/bun-linux-$bun_arch/bun" /usr/local/bin/bun',
      'ln -sf /usr/local/bin/bun /usr/local/bin/bunx',
      `test "$(env -i PATH=/usr/local/bin:/usr/bin:/bin bun --version)" = "${version}"`);
  }
  if (installRust) {
    const channel = [...rustChannels][0] ?? "stable";
    const options = [...rust.components.map(component => `-c ${component}`), ...rust.targets.map(target => `-t ${target}`)].join(" ");
    extra(`Rust ${channel}${rustChannels.size ? "" : " (no pin declared)"}${rust.components.length ? ` with ${rust.components.join(", ")}` : ""} on the system PATH`,
      'case "$(uname -m)" in x86_64) rust_triple=x86_64-unknown-linux-gnu ;; aarch64|arm64) rust_triple=aarch64-unknown-linux-gnu ;; *) echo "Unsupported Rust architecture" >&2; exit 1 ;; esac',
      'command -v cc >/dev/null 2>&1 || { echo "Rust builds need a C linker" >&2; exit 1; }',
      'curl -fsSL "https://static.rust-lang.org/rustup/dist/$rust_triple/rustup-init" -o "$setup_tmp/rustup-init"',
      'chmod 0755 "$setup_tmp/rustup-init"',
      `RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo "$setup_tmp/rustup-init" -y --no-modify-path --profile ${rust.profile} --default-toolchain ${channel}${options ? " " + options : ""}`,
      'rust_bin=$(dirname "$(RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo /usr/local/cargo/bin/rustup which rustc)")',
      'for rust_tool in "$rust_bin"/*; do ln -sf "$rust_tool" /usr/local/bin/; done',
      `case "$(env -i PATH=/usr/local/bin:/usr/bin:/bin rustc --version)" in ${rustVersionPattern(channel)}) ;; *) echo "Rust version mismatch" >&2; exit 1 ;; esac`,
      "env -i PATH=/usr/local/bin:/usr/bin:/bin cargo --version >/dev/null",
      ...rust.components.includes("clippy") || rust.profile === "default" ? ["env -i PATH=/usr/local/bin:/usr/bin:/bin cargo clippy --version >/dev/null"] : [],
      ...rust.components.includes("rustfmt") || rust.profile === "default" ? ["env -i PATH=/usr/local/bin:/usr/bin:/bin rustfmt --version >/dev/null"] : []);
  }
  if (installPython) {
    const version = [...python][0]!, minor = /^(\d+\.\d+)/.exec(version)![1]!;
    extra(`Python ${version} on the system PATH`,
      'test -n "$uv_bin" || { echo "uv is required to install Python" >&2; exit 1; }',
      "export UV_PYTHON_INSTALL_DIR=/usr/local/share/uv/python UV_PYTHON_PREFERENCE=only-managed",
      `"$uv_bin" python install ${version}`,
      `python_exe=$("$uv_bin" python find ${version})`,
      `for python_name in python python3 python${minor}; do ln -sf "$python_exe" "/usr/local/bin/$python_name"; done`,
      `case "$(env -i PATH=/usr/local/bin:/usr/bin:/bin python3 --version)" in "Python ${/^\d+\.\d+\.\d+$/.test(version) ? version : version + "."}"*) ;; *) echo "Python version mismatch" >&2; exit 1 ;; esac`);
  }
  if (manager && manager[1] !== "bun") {
    const tool = manager[1]!, version = manager[2]!;
    // Modern Yarn publishes its standalone CLI under a different package.
    const distribution = tool === "yarn" && !version.startsWith("1.") ? "@yarnpkg/cli-dist" : tool;
    lines.push(`npm install --global --prefix /usr/local ${distribution}@${version}`,
      `test "$(env -i PATH=/usr/local/bin:/usr/bin:/bin ${tool} --version)" = "${version}"`);
    steps.push(`${tool} ${version} on the system PATH`);
  }
  const families = new Set(presentLocks.map(file => file.startsWith("bun.lock") ? "bun" : file === "pnpm-lock.yaml" ? "pnpm" : file === "yarn.lock" ? "yarn" : "npm"));
  if (families.size > 1) issues.push("Repository has conflicting package-manager lockfiles");
  else if (families.size) {
    const family = [...families][0]!;
    if (manager && manager[1] !== family) issues.push("Repository packageManager conflicts with its lockfile");
    if (family === "pnpm" || family === "yarn") {
      if (!manager || manager[1] !== family) issues.push(`Repository declares no exact ${family} packageManager pin`);
    }
    const command = nestedCommand(family, manager?.[2]);
    lines.push(command); steps.push(command);
  }
  for (const { directory, family } of nestedInstalls) {
    const command = nestedCommand(family, manager?.[2]);
    extra(`${command} (${directory})`, `(cd "${directory}" && ${command})`);
  }
  const body = lines.join("\n") + "\n";
  return { installScript: `${setupMarker}\n# sha256:${hash(body)}\n${body}`, reason: issues.length ? boundedReasons([...issues, ...skipped]) : null, steps, extras, skipped };
}
