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
/** Snapshot markers for an extra declaration that could not be read, which says
 * nothing about whether it exists. Each kind falls back on the script in place. */
export const unavailable = { packages: "?packages", rust: "?rust", python: "?python", nested: "?nested-lockfiles" } as const;
/** Stands for an extra declaration that is no regular file of a readable size. */
const unusable = "\0";
const maxNestedLockfiles = 8, maxPackages = 32;
const directoryName = /^[A-Za-z0-9_@][A-Za-z0-9_.@-]{0,63}$/;
// Directories whose lockfiles belong to somebody else's tree or to test data.
const nestedSkip = new Set(["node_modules", "vendor", "third_party", "target", "dist", "build", "fixtures", "testdata", "__fixtures__"]);
/** Whether a path names a lockfile one or two directories below the root. Anything else is out of bounds. */
function nestedLockfile(path: string): boolean {
  const parts = path.split("/");
  if (parts.length < 2 || parts.length > 3 || !locks.has(parts.at(-1)!)) return false;
  return parts.slice(0, -1).every(part => directoryName.test(part) && !nestedSkip.has(part.toLowerCase()));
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
/** What an intact script sets up, or null when it is not exactly what this
 * generator writes. The checksum alone proves only that the text matches it;
 * here the declarations are read back and derived again, with every check a
 * repository's own values get, and the result must be the same bytes. A script
 * whose declaration those checks no longer accept is therefore not recognised. */
export function readGeneratedSetup(script: string | undefined): { files: RepositorySetupFiles; setup: RepositorySetup } | null {
  if (!script || !generatedRepositorySetup(script)) return null;
  const files: RepositorySetupFiles = {};
  const value = (pattern: RegExp) => pattern.exec(script)?.slice(1);
  const node = value(/^test "\$\(env -i \S+ node --version\)" = "v([\d.]+)"$/m), bun = value(/^test "\$\(env -i \S+ bun --version\)" = "([\d.]+)"$/m);
  if (node) files[".node-version"] = node[0]!;
  if (bun) files[".bun-version"] = bun[0]!;
  const manager = value(/^npm install --global --prefix \/usr\/local (?:@yarnpkg\/cli-dist|npm|pnpm|yarn)@([\d.]+)\ntest "\$\(env -i \S+ (npm|pnpm|yarn) --version\)"/m);
  if (manager) files["package.json"] = JSON.stringify({ packageManager: `${manager[1]}@${manager[0]}` });
  const install = value(/^(bun|npm|pnpm|yarn) (?:install --(?:frozen-lockfile|immutable)|ci)$/m);
  if (install) files[lockfileOf[install[0] as LockFamily]] = "";
  const packages = value(/^apt-get install -y -qq --no-install-recommends (.+)$/m);
  if (packages) files[packageListFile] = packages[0]!.split(" ").join("\n");
  const rust = value(/ --profile (\S+) --default-toolchain (\S+)((?: -[ct] [\w.-]+)*)$/m);
  if (rust) {
    const list = (flag: string) => [...rust[2]!.matchAll(/ -([ct]) (\S+)/g)].filter(option => option[1] === flag).map(option => `"${option[2]}"`).join(", ");
    files["rust-toolchain.toml"] = `[toolchain]\nchannel = "${rust[1]}"\nprofile = "${rust[0]}"\ncomponents = [${list("c")}]\ntargets = [${list("t")}]\n`;
  }
  const python = value(/^"\$uv_bin" python install (\S+)$/m);
  if (python) files[".python-version"] = python[0]!;
  for (const nested of script.matchAll(/^\(cd "([^"\n]+)" && (bun|npm|pnpm|yarn) /gm)) files[`${nested[1]}/${lockfileOf[nested[2] as LockFamily]}`] = "";
  const setup = deriveRepositorySetup(files);
  return setup.reason === null && setup.installScript === script ? { files, setup } : null;
}
/** Steps of `derived` that the setup in place does not run. */
export function missingExtras(inPlace: RepositorySetup | undefined, derived: RepositorySetup): string[] {
  return derived.extras.filter(extra => !inPlace?.extras.some(present => present.lines === extra.lines)).map(extra => extra.step);
}
/** Whether an operator's script is enough: exactly the root setup, or every
 * step when the repository has no root setup of its own to fall back on. */
export function carriesRequiredSetup(inPlace: RepositorySetup, derived: RepositorySetup): boolean {
  return inPlace.rootSetup === derived.rootSetup && (derived.rootSetup !== null || !missingExtras(inPlace, derived).length);
}
/** Whether some additional declaration could not be read in this snapshot. */
export const hasUnread = (files: RepositorySetupFiles) => Object.values(unavailable).some(marker => Object.hasOwn(files, marker));
/** Replace each kind that could not be read by what the first readable script
 * in `inPlace` sets up for it. Kinds that were read are untouched. */
function retainUnavailable(files: RepositorySetupFiles, inPlace: (string | undefined)[]): RepositorySetupFiles {
  if (!hasUnread(files)) return files;
  let kept: RepositorySetupFiles | undefined;
  for (const script of inPlace) if ((kept = readGeneratedSetup(script)?.files)) break;
  const result = { ...files };
  const own = { packages: (name: string) => name === packageListFile, rust: (name: string) => name.startsWith("rust-toolchain"),
    python: (name: string) => name === ".python-version", nested: (name: string) => name !== packageListFile && name.includes("/") };
  for (const kind of Object.keys(own) as (keyof typeof own)[]) {
    if (!Object.hasOwn(files, unavailable[kind])) continue;
    // One of two files that was read cannot speak for the kind either.
    for (const name of Object.keys(result)) if (own[kind](name)) delete result[name];
    for (const [name, text] of Object.entries(kept ?? {})) if (own[kind](name)) result[name] = text;
  }
  return result;
}

type TreeEntry = { path: string; type: string; mode: string; sha: string; size?: number };
const objectId = (value: unknown) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const modes: Record<string, RegExp> = { blob: /^(?:100\d{3}|120000)$/, tree: /^040000$/, commit: /^160000$/ };
/** Every field an answer rests on is there. An entry that lacks one says
 * nothing about its file, which is not the same as an unusable file. */
function wholeListing(listing: { tree?: unknown; truncated?: unknown } | null): listing is { tree: TreeEntry[]; truncated: boolean } {
  return typeof listing?.truncated === "boolean" && Array.isArray(listing.tree) && listing.tree.every((entry: Record<string, unknown> | null) =>
    typeof entry?.path === "string" && entry.path !== "" && typeof entry.type === "string" && Object.hasOwn(modes, entry.type) && modes[entry.type]!.test(String(entry.mode))
    && objectId(entry.sha) && (entry.type !== "blob" || Number.isSafeInteger(entry.size) && Number(entry.size) >= 0));
}
/** The bytes of a blob response, or null unless they are exactly the declared file. */
function blobBytes(blob: { encoding?: unknown; content?: unknown } | null, size: number): Buffer | null {
  if (blob?.encoding !== "base64" || typeof blob.content !== "string" || blob.content.length > 100000) return null;
  // Buffer.from skips what it cannot decode, so compare what it understood.
  const content = blob.content.replace(/\r?\n/g, ""), bytes = Buffer.from(content, "base64");
  return bytes.length === size && bytes.toString("base64") === content ? bytes : null;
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
  if (tree.truncated || !Array.isArray(tree.tree) || tree.tree.length > 2000
    || tree.tree.some((entry: Record<string, unknown> | null) => typeof entry?.path !== "string")) throw new Error("repository snapshot incomplete");
  const files: RepositorySetupFiles = {};
  const regular = (entry: Record<string, unknown>) => entry.type === "blob" && ["100644", "100755"].includes(String(entry.mode));
  const blobText = async (entry: Record<string, unknown>) => {
    if (!regular(entry) || !/^[a-f0-9]{40}$/.test(String(entry.sha))) throw new Error("invalid setup file");
    if (!Number.isSafeInteger(entry.size) || Number(entry.size) > 65536) throw new Error("setup file too large");
    const blob = await read(`repos/${repository}/git/blobs/${entry.sha}`);
    const bytes = blobBytes(blob, Number(entry.size)); if (!bytes) throw new Error("invalid setup file");
    return bytes.toString("utf8");
  };
  for (const entry of tree.tree) {
    if (markers.has(entry.path)) { files[entry.path] = regular(entry) ? "" : unusable; continue; }
    if (!manifests.has(entry.path) && !locks.has(entry.path)) continue;
    if (!regular(entry) || !/^[a-f0-9]{40}$/.test(entry.sha)) throw new Error("invalid setup file");
    files[entry.path] = locks.has(entry.path) ? "" : await blobText(entry);
  }
  // The root setup needs only its own entries. Beside a malformed one, no
  // additional kind can be told absent, so all of them count as unread.
  if (!wholeListing(tree)) { for (const marker of Object.values(unavailable)) files[marker] = ""; return files; }
  const listing = async (endpoint: string) => {
    const value = await read(endpoint); if (!wholeListing(value)) throw new Error("repository listing malformed"); return value;
  };
  // The extra declarations come after everything the root setup needs, so a
  // slow or failed read here cannot fail the snapshot. It records its kind as
  // unavailable, which is neither "absent" nor "unusable".
  const extra = async (kind: keyof typeof unavailable, body: () => Promise<void>) => {
    try { await body(); } catch { guard(); files[unavailable[kind]] = ""; }
  };
  // A link, a directory or an oversized file is an answer: it is unusable.
  const extraText = async (entry: Record<string, unknown>) =>
    !regular(entry) || Number(entry.size) > 65536 ? unusable : blobText(entry);
  const [packageDirectory, packageFile] = packageListFile.split("/") as [string, string];
  for (const entry of tree.tree) {
    if (extraManifests.has(entry.path)) await extra(entry.path === ".python-version" ? "python" : "rust", async () => { files[entry.path] = await extraText(entry); });
    if (entry.path === packageDirectory && entry.type === "tree") await extra("packages", async () => {
      const directory = await listing(`repos/${repository}/git/trees/${entry.sha}`);
      const list = directory.tree.find(item => item.path === packageFile);
      if (list) files[packageListFile] = await extraText(list);
      else if (directory.truncated) throw new Error("package directory incomplete");
    });
  }
  // Nested lockfiles are bounded: one recursive listing, only when the root has directories.
  if (tree.tree.some(entry => entry.type === "tree")) await extra("nested", async () => {
    const all = await listing(`repos/${repository}/git/trees/${commit.sha}?recursive=1`);
    if (all.truncated) throw new Error("repository listing incomplete");
    let found = 0;
    for (const entry of all.tree) if (nestedLockfile(entry.path) && ++found <= 64) files[entry.path] = regular(entry) ? "" : unusable;
  });
  return files;
}

type LockFamily = "bun" | "npm" | "pnpm" | "yarn";
const lockfileOf: Record<LockFamily, string> = { bun: "bun.lock", npm: "package-lock.json", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock" };
function installCommand(family: LockFamily, managerVersion?: string): string {
  return family === "bun" ? "bun install --frozen-lockfile" : family === "npm" ? "npm ci" : family === "yarn" && managerVersion?.startsWith("1.") ? "yarn install --frozen-lockfile" : family === "yarn" ? "yarn install --immutable" : "pnpm install --frozen-lockfile";
}
type RustSpec = { channel?: string; profile: "minimal" | "default"; components: string[]; targets: string[] };
const rustChannel = (value: string) => /^(?:stable|\d{1,4}\.\d{1,4}(?:\.\d{1,4})?|nightly-\d{4}-\d{2}-\d{2})$/.test(value) ? value : undefined;
const pythonVersion = (value: string) => /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(value) ? value : undefined;
/** Read the toolchain a rust-toolchain file names. Every value that reaches the
 * script is an allowlisted word; repository text is never interpolated. The
 * whole file must be valid TOML: Bun's parser refuses what a hand-written one
 * would read past, and every process that prepares an environment runs Bun. */
function rustSpec(text: string, toml: boolean, issues: string[]): RustSpec {
  const spec: RustSpec = { profile: "minimal", components: [], targets: [] };
  if (!toml) {
    // The older format: the file holds nothing but the channel.
    const named = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
    if (named.length === 1 && rustChannel(named[0]!)) { spec.channel = named[0]!; return spec; }
  }
  let table: unknown;
  try { table = (Bun.TOML.parse(text) as Record<string, unknown>).toolchain; }
  catch { issues.push(toml ? "Repository rust-toolchain.toml is not valid TOML" : "Repository rust-toolchain declares no exact Rust channel"); return spec; }
  if (!table || typeof table !== "object" || Array.isArray(table)) { issues.push("Repository rust-toolchain.toml has no [toolchain] table"); return spec; }
  const values = new Map<string, unknown>(Object.entries(table));
  if (values.has("path")) issues.push("Repository rust-toolchain.toml selects a toolchain by path, which cannot be reproduced");
  for (const key of values.keys()) if (!["path", "channel", "profile", "components", "targets"].includes(key)) issues.push("Repository rust-toolchain.toml has a key that is not supported");
  const array = (key: string) => {
    const list = values.get(key) ?? [];
    if (Array.isArray(list) && list.length <= 16 && list.every(value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value))) return list as string[];
    issues.push(`Repository rust-toolchain.toml has an unsupported ${key} list`); return [];
  };
  const channel = values.get("channel"), profile = values.get("profile");
  if (channel !== undefined) {
    const exactChannel = typeof channel === "string" ? rustChannel(channel) : undefined;
    if (exactChannel) spec.channel = exactChannel; else issues.push("Repository declares no exact Rust channel pin");
  }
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
  /** The script of the root setup alone, or null when the repository has none
   * and only additional declarations give it something to set up. */
  rootSetup: string | null;
  /** The only fault is that nothing usable was found while a read failed. */
  undetermined: boolean;
  /** The steps beyond the root setup, each with the script lines it adds. */
  extras: { step: string; lines: string }[];
  /** Extra declarations left out of the script, and why. */
  skipped: string[];
}
/** `inPlace` are the scripts that speak for a kind the snapshot could not read,
 * the most authoritative first. */
export function deriveRepositorySetup(snapshot: RepositorySetupFiles, ...inPlace: (string | undefined)[]): RepositorySetup {
  const files = retainUnavailable(snapshot, inPlace);
  const pins = { bun: new Set<string>(), node: new Set<string>() };
  const needed = new Set<"bun" | "node">();
  const issues: string[] = [], rustIssues: string[] = [], pythonIssues: string[] = [], skipped: string[] = [];
  const add = (tool: "bun" | "node", value: unknown) => { if (value !== undefined) needed.add(tool); const pin = exact(value); if (pin) pins[tool].add(pin); };
  let pkg: Record<string, unknown> = {};
  try { pkg = JSON.parse(files["package.json"] ?? "{}"); if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error(); }
  catch { return { installScript: "", reason: "Repository package.json is invalid; setup cannot be derived", steps: [], rootSetup: null, undetermined: false, extras: [], skipped: [] }; }
  const engines = pkg.engines as Record<string, unknown> | undefined;
  const volta = pkg.volta as Record<string, unknown> | undefined;
  for (const tool of ["bun", "node"] as const) { add(tool, engines?.[tool]); add(tool, volta?.[tool]); }
  add("bun", files[".bun-version"]); add("node", files[".node-version"]); add("node", files[".nvmrc"]);
  const python = new Set<string>(), rustChannels = new Set<string>();
  let rustNeeded = Object.hasOwn(files, "Cargo.toml") && files["Cargo.toml"] !== unusable;
  // Extra kinds are judged on the whole declaration: a line that lists fallback
  // versions, or two lines, names every version it holds.
  for (const line of (files[".tool-versions"] ?? "").split(/\r?\n/)) {
    const root = /^\s*(bun|nodejs)\s+(\S+)/.exec(line);
    if (root) add(root[1] === "bun" ? "bun" : "node", root[2]);
    const [tool, ...versions] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (tool !== "python" && tool !== "rust") continue;
    // The kind's own file is unknown, so this one cannot speak for the kind.
    if (Object.hasOwn(files, unavailable[tool])) continue;
    const [known, pin, unpinned] = tool === "python" ? [python, pythonVersion, () => pythonIssues.push("Repository declares no exact Python version pin")] as const
      : [rustChannels, rustChannel, () => rustIssues.push("Repository declares no exact Rust channel pin")] as const;
    if (tool === "rust") rustNeeded = true;
    if (!versions.length) unpinned();
    for (const version of versions) { const value = pin(version); if (value) known.add(value); else unpinned(); }
  }
  if (files[".python-version"] !== undefined) {
    const named = files[".python-version"].split(/\r?\n/).map(line => line.replace(/#.*/, "").trim()).filter(Boolean);
    const pin = named.length === 1 ? pythonVersion(named[0]!) : undefined;
    if (pin) python.add(pin);
    else pythonIssues.push(files[".python-version"] === unusable ? "Repository .python-version is not a readable file" : named.length > 1 ? "Repository .python-version names more than one Python version" : "Repository declares no exact Python version pin");
  }
  const rustFiles = ["rust-toolchain.toml", "rust-toolchain"].filter(file => files[file] !== undefined);
  const rustSpecs = rustFiles.map(file => rustSpec(files[file]!, file.endsWith(".toml"), rustIssues));
  // Without its own file or the script in place, a Cargo root must not fall
  // back to stable beside a pin nobody could read.
  if (Object.hasOwn(files, unavailable.rust)) rustNeeded = false;
  if (rustFiles.length) rustNeeded = true;
  if (files["Cargo.toml"] === unusable && !rustNeeded && !Object.hasOwn(files, unavailable.rust)) rustIssues.push("Repository Cargo.toml is not a regular file");
  if (rustSpecs.length > 1 && JSON.stringify(rustSpecs[0]) !== JSON.stringify(rustSpecs[1])) rustIssues.push("Repository has conflicting rust-toolchain and rust-toolchain.toml files");
  const rust = rustSpecs[0] ?? { profile: "minimal" as const, components: [], targets: [] };
  if (rust.channel) rustChannels.add(rust.channel);
  if (rustChannels.size > 1) rustIssues.push("Repository declares conflicting Rust channel pins");
  if (python.size > 1) pythonIssues.push("Repository declares conflicting Python version pins");
  const packages: string[] = [], packageIssues: string[] = [];
  if (files[packageListFile] !== undefined) {
    for (const line of files[packageListFile].split(/\r?\n/)) {
      const name = line.replace(/#.*/, "").trim(); if (!name) continue;
      if (/^[a-z0-9][a-z0-9+.-]{0,62}[a-z0-9+.]$/.test(name)) { if (!packages.includes(name)) packages.push(name); }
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
  const nested = new Map<string, Set<LockFamily>>(), irregular = new Map<string, string>();
  const familyOf = (file: string) => file.startsWith("bun.lock") ? "bun" as const : file === "pnpm-lock.yaml" ? "pnpm" as const : file === "yarn.lock" ? "yarn" as const : "npm" as const;
  for (const file of Object.keys(files)) {
    const cut = file.lastIndexOf("/");
    if (cut < 0 || !locks.has(file.slice(cut + 1)) || !nestedLockfile(file)) continue;
    const directory = file.slice(0, cut), families = nested.get(directory) ?? new Set();
    families.add(familyOf(file.slice(cut + 1))); nested.set(directory, families);
    if (files[file] === unusable) irregular.set(directory, file);
  }
  if (nested.size > maxNestedLockfiles) skipped.push(`Repository has lockfiles in more than ${maxNestedLockfiles} subdirectories; only the first ${maxNestedLockfiles} are installed`);
  const nestedInstalls: { directory: string; family: LockFamily }[] = [];
  for (const [directory, families] of [...nested].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).slice(0, maxNestedLockfiles)) {
    if (irregular.has(directory)) { skipped.push(`Repository lockfile ${irregular.get(directory)} is not a regular file`); continue; }
    if (families.size > 1) { skipped.push(`Repository has conflicting package-manager lockfiles in ${directory}`); continue; }
    const family = [...families][0]!;
    const tool = family === "bun" ? "bun" : "node";
    if (pins[tool].size !== 1) { skipped.push(`Repository declares no exact ${tool === "bun" ? "Bun" : "Node"} version pin for ${directory}`); continue; }
    if ((family === "pnpm" || family === "yarn") && manager?.[1] !== family) { skipped.push(`Repository declares no exact ${family} packageManager pin for ${directory}`); continue; }
    nestedInstalls.push({ directory, family });
  }
  const unread = Object.entries({ packages: packageListFile, rust: "The Rust toolchain file", python: ".python-version", nested: "Lockfiles in subdirectories" })
    .filter(([kind]) => Object.hasOwn(files, unavailable[kind as keyof typeof unavailable])).map(([, name]) => name);
  for (const name of unread) skipped.push(`${name} could not be read; the setup already in place for it is kept`);
  if (pkg.packageManager !== undefined && !manager) issues.push("Repository declares no supported exact packageManager version pin");
  const nothing = !needed.size && !installRust && !installPython && !installPackages;
  const undetermined = nothing && !issues.length && unread.length > 0;
  if (nothing) issues.push("Repository declares no exact Bun, Node, Rust or Python toolchain pin");
  for (const tool of needed) {
    if (!pins[tool].size) issues.push(`Repository declares no exact ${tool === "bun" ? "Bun" : "Node"} version pin`);
    if (pins[tool].size > 1) issues.push(`Repository declares conflicting ${tool === "bun" ? "Bun" : "Node"} version pins`);
  }
  const steps: string[] = [];
  const extras: RepositorySetup["extras"] = [];
  // uv may live outside the system PATH the rest of the script runs on.
  const prepare = (uv: boolean) => ["set -eu", ...uv ? ['uv_bin=$(command -v uv || true)'] : [], "export PATH=/usr/local/bin:/usr/bin:/bin", "setup_tmp=$(mktemp -d)", "trap 'rm -rf \"$setup_tmp\"' EXIT", "cd \"$(git rev-parse --show-toplevel)\""];
  const lines = prepare(installPython), rootLines = prepare(false);
  const root = (...body: string[]) => { lines.push(...body); rootLines.push(...body); };
  const extra = (step: string, ...body: string[]) => {
    steps.push(step); extras.push({ step, lines: body.join("\n") });
    lines.push(...body);
  };
  if (installPackages) {
    const list = packages.join(" ");
    extra(`System packages: ${list}`, "export DEBIAN_FRONTEND=noninteractive", "apt-get update -qq", `apt-get install -y -qq --no-install-recommends ${list}`,
      `for apt_package in ${list}; do test "$(dpkg-query -W -f='\${db:Status-Abbrev}' "$apt_package" 2>/dev/null)" = "ii " || { echo "Package $apt_package was not installed" >&2; exit 1; }; done`);
  }
  if (pins.node.size === 1) {
    const version = [...pins.node][0]!; steps.push(`Node ${version} on the system PATH`);
    root('case "$(uname -m)" in x86_64) node_arch=x64 ;; aarch64|arm64) node_arch=arm64 ;; *) echo "Unsupported Node architecture" >&2; exit 1 ;; esac',
      `curl -fsSL "https://nodejs.org/dist/v${version}/node-v${version}-linux-$node_arch.tar.xz" -o "$setup_tmp/node.tar.xz"`,
      'tar -xJf "$setup_tmp/node.tar.xz" -C /usr/local --strip-components=1',
      `test "$(env -i PATH=/usr/local/bin:/usr/bin:/bin node --version)" = "v${version}"`);
  }
  if (pins.bun.size === 1) {
    const version = [...pins.bun][0]!; steps.push(`Bun ${version} on the system PATH`);
    root('case "$(uname -m)" in x86_64) bun_arch=x64-baseline ;; aarch64|arm64) bun_arch=aarch64 ;; *) echo "Unsupported Bun architecture" >&2; exit 1 ;; esac',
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
    root(`npm install --global --prefix /usr/local ${distribution}@${version}`,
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
    const command = installCommand(family, manager?.[2]);
    root(command); steps.push(command);
  }
  for (const { directory, family } of nestedInstalls) {
    const command = installCommand(family, manager?.[2]);
    extra(`${command} (${directory})`, `(cd "${directory}" && ${command})`);
  }
  const script = (body: string) => `${setupMarker}\n# sha256:${hash(body)}\n${body}`;
  const all = [...new Set(skipped)];
  return { installScript: script(lines.join("\n") + "\n"), reason: issues.length ? boundedReasons([...issues, ...all]) : null, steps,
    rootSetup: needed.size ? script(rootLines.join("\n") + "\n") : null, undetermined, extras, skipped: all };
}
