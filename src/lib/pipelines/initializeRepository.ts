import fsSync from "node:fs";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { appendBridgeReports, readBridgeChannel, bridgeReportComplete } from "@/lib/bridge/store";
import { stateDir } from "@/lib/configDir";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { brokenGitMetadataMessage, gitMetadataState, namesBrokenGitMetadata } from "@/lib/git/unfinishedRepository";
import { directoryProjectId, localRepositoryProjectId } from "@/lib/projects/identity";
import { projectSuccessionFor, recordProjectSuccessions } from "@/lib/projects/succession";
import { globalCache } from "@/lib/scanner/caches";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { waitForStateLock } from "@/lib/state/lockWait";
import { publishNoReplace } from "./dependencyScratch";
import { canonicalSensitiveText } from "@/lib/privacy/canonicalText";
import { knownProviderSecretOffset } from "@/lib/accounts/providerSecretRedaction";
import { AUTHORIZATION_HEADER, BEARER_TOKEN, COOKIE_HEADER, JWT_PATTERN, TOKEN_FAMILY_PATTERN } from "@/lib/view/compactText";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { realExec } from "@/lib/workflows/provision";

import { CONTROLLER_ARTIFACT_DIRECTORY } from "./controllerArtifacts";
import { preflightPipelineRepo } from "./preflight";
import type { PipelineRepoPreflight, RepositoryInitialization } from "./types";

export const BASELINE_IGNORE_PATTERNS = [
  ".env*", "*.pem", "*.key", "*.p12", "*.pfx", "*.ppk", "*.jks", "*.keystore", "id_rsa*", "id_ed25519*",
  ".htpasswd", "*.htpasswd",
  "*credential*", "*secret*", ".gitconfig*", ".npmrc*", ".yarnrc*", ".pypirc*", ".netrc*", ".git-credentials*", "auth.json", "token.json", "tokens.json",
  ".aws/", ".docker/", ".terraform/", "*.tfstate*", ".ssh/", ".gnupg/", ".azure/", ".kube/", ".config/",
  "node_modules/", ".next/", "dist/", "build/", "out/", "coverage/",
  ".delegatus-initialization*", ".cache/", ".venv/", "venv/", "__pycache__/", ".DS_Store",
] as const;
const OMIT_NAME = /^(?:\.env.*|.*\.(?:pem|key|p12|pfx|ppk|jks|keystore|htpasswd)|\.htpasswd|id_(?:rsa|ed25519).*|.*(?:credential|secret).*|\.(?:(?:gitconfig|npmrc|yarnrc|pypirc|netrc|git-credentials).*|aws|docker|terraform|ssh|gnupg|azure|kube|config)|(?:auth|tokens?)\.json|.*\.tfstate.*|\.delegatus-initialization.*|node_modules|\.next|dist|build|out|coverage|\.cache|\.?venv|__pycache__|\.DS_Store)$/i;
const SECRET_ASSIGNMENT = /(?:aws[_-]?secret[_-]?access[_-]?key|password|passwd|pass|pwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|authorization|bearer|secret|token)\b\s*["']?\s*[:=]\s*["']?[^\s"'\x00]+/i;
const SECRET_PATTERNS = [AUTHORIZATION_HEADER, BEARER_TOKEN, COOKIE_HEADER, JWT_PATTERN, TOKEN_FAMILY_PATTERN]
  .map(pattern => new RegExp(pattern === AUTHORIZATION_HEADER || pattern === COOKIE_HEADER
    ? pattern.source.replaceAll("\\s", "[\\t ]") : pattern.source, pattern.flags.replace("g", "")));
const MARKER = "delegatus-initialization.json";
/** Where a finished repository keeps the metadata of the init that never finished. */
const UNFINISHED_METADATA = "delegatus-unfinished-git";
const INITIALIZED_MESSAGE = "Delegatus initialized a local Git repository on main and created its first baseline commit.";
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);
// These carry private text and ignore themselves, so they are listed, never read.
const controllerHandoffs = (relative: string) => ("/" + relative).endsWith("/" + CONTROLLER_ARTIFACT_DIRECTORY);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
// Refusal needs a boolean; avoid the display redactor's per-character decoded
// copies and unbounded assignment-prefix backtracking on source files.
const containsSecret = (value: string) => SECRET_ASSIGNMENT.test(value)
  || /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i.test(value)
  || /-----BEGIN (?:PGP )?[A-Z ]*PRIVATE KEY(?: BLOCK)?-----/.test(value)
  || SECRET_PATTERNS.some(pattern => pattern.test(value)) || knownProviderSecretOffset(value) !== -1;
function secret(value: string): boolean {
  if (containsSecret(value)) return true;
  const decoded = canonicalSensitiveText(value, true);
  return decoded.error || decoded.text !== value && containsSecret(decoded.text);
}
const label = (value: string) => secret(value) ? "[private path]" : value;
const limit = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("invalid repository initialization limit");
  return value;
};

async function canonical(value: string): Promise<string> {
  try { return await fs.realpath(value); } catch (error) { if (missing(error)) return path.resolve(value); throw error; }
}

/** This guard runs on real paths before any project mutation. */
async function assertNoRepositoryAncestor(candidate: string): Promise<void> {
  for (let ancestor = path.dirname(candidate); ; ancestor = path.dirname(ancestor)) {
    try {
      await fs.lstat(path.join(ancestor, ".git"));
      throw new Error("initialization refused inside an existing repository's working tree; select its repository root");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (ancestor === path.dirname(ancestor)) return;
  }
}

/** The folder's own .git, which may only be missing or an init that never
 * finished. The stamp changes when anybody else completes or replaces it. */
async function ownMetadata(candidate: string): Promise<string | null> {
  const entry = path.join(candidate, ".git");
  const state = await gitMetadataState(entry);
  if (state === "absent") return null;
  if (state === "may-hold-history") throw new Error(await brokenGitMetadataMessage(candidate));
  const stat = await fs.lstat(entry);
  return [stat.dev, stat.ino, stat.mtimeMs].join(":");
}

export async function assertSafeRepositoryRoot(candidate: string): Promise<void> {
  const homes = [os.homedir(), os.userInfo().homedir, process.env.HOME].filter((value): value is string => !!value);
  for (const home of homes) if (inside(await canonical(home), candidate)) throw new Error("initialization refused for the home directory or its ancestors");
  const configs = [process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")];
  for (const state of [stateDir(), ...configs.flatMap(config => ["delegatus", "agent-log-viewer"].map(name => path.join(config, name, "state")))]) {
    const real = await canonical(state);
    if (inside(candidate, real) || inside(real, candidate)) throw new Error("initialization refused for the Delegatus state directory");
  }
  const system = ["bin", "sbin", "etc", "usr", "lib", "lib64", "dev", "proc", "sys", "run", "boot", "opt", "System", "Library", "Applications", "Windows", "Program Files"];
  const root = path.parse(candidate).root;
  if (candidate === root || system.some(name => inside(candidate, path.join(root, name)))
    || ["tmp", "var", "home", "Users", "root", "mnt", "media", "srv"].some(name => candidate === path.join(root, name))
    || (inside(candidate, path.join(root, "var")) && !inside(candidate, path.join(root, "var", "tmp")))) {
    throw new Error("initialization refused for a system path");
  }
}

type Snapshot = { relative: string; data: Buffer; mode: number; dev: number; ino: number; mtimeMs: number; size: number };
async function readFile(root: string, relative: string, maxBytes = limit("LLV_PIPELINE_INIT_MAX_FILE_BYTES", 2 * 1024 * 1024)): Promise<Snapshot> {
  if (await fs.realpath(path.dirname(path.join(root, relative))) !== path.dirname(path.join(root, relative))) throw new Error("project directory identity changed during initialization; retry");
  const file = await fs.open(path.join(root, relative), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("initialization refused for a linked or special file");
    if (stat.size > maxBytes) throw new Error("project changed while preparing its initial commit; retry");
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("project changed while preparing its initial commit; retry");
    const after = await file.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error("project changed while preparing its initial commit; retry");
    return { relative, data: data.subarray(0, stat.size), mode: stat.mode, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size };
  } finally { await file.close(); }
}

async function snapshot(root: string) {
  const directories: { relative: string; ino: number; dev: number }[] = [];
  const maxFiles = limit("LLV_PIPELINE_INIT_MAX_FILES", 2000);
  const maxBytes = limit("LLV_PIPELINE_INIT_MAX_BYTES", 32 * 1024 * 1024);
  const maxFileBytes = limit("LLV_PIPELINE_INIT_MAX_FILE_BYTES", 2 * 1024 * 1024);
  const files: Snapshot[] = [], ignored: string[] = [];
  let count = 0, bytes = 0, pathBytes = 0;
  const walk = async (directory: string): Promise<void> => {
    const stat = await fs.lstat(path.join(root, directory));
    if (!stat.isDirectory()) throw new Error("project directory identity changed during initialization; retry");
    directories.push({ relative: directory, ino: stat.ino, dev: stat.dev });
    const entries = await fs.opendir(path.join(root, directory));
    for await (const entry of entries) {
      // The caller admitted the folder's own metadata; it is never content.
      if (!directory && entry.name === ".git") continue;
      if (++count > maxFiles) throw new Error("project exceeds the initial commit file-count bound");
      const relative = directory ? directory + "/" + entry.name : entry.name;
      if (/[\x00-\x1f\x7f]/.test(relative)) throw new Error("project contains a path with control characters");
      pathBytes += Buffer.byteLength(relative);
      if (pathBytes > 4_000) throw new Error("project exceeds the initial commit path-list bound");
      if (secret(relative)) throw new Error("project contains a path matching secret patterns; initialization refused");
      if (entry.name === ".gitignore" && !entry.isFile()) throw new Error("existing gitignore cannot be merged safely; initialization refused");
      if (OMIT_NAME.test(entry.name) || controllerHandoffs(relative)) { ignored.push(relative); continue; }
      if (entry.isDirectory()) {
        try { await fs.lstat(path.join(root, relative, ".git")); ignored.push(relative); continue; }
        catch (error) { if (!missing(error)) throw error; }
        await walk(relative);
      } else if (entry.isFile()) {
        const stat = await fs.lstat(path.join(root, relative));
        if (entry.name === ".gitignore" && (stat.size > maxFileBytes || stat.nlink !== 1)) throw new Error("existing gitignore cannot be merged safely; initialization refused");
        if (stat.size > maxFileBytes || stat.nlink !== 1) { ignored.push(relative); continue; }
        if (bytes + stat.size > maxBytes) throw new Error("project exceeds the initial commit size bound");
        const file = await readFile(root, relative, Math.min(maxFileBytes, maxBytes - bytes));
        bytes += file.size;
        if (file.data.length > maxFileBytes) throw new Error("project changed while preparing its initial commit; retry");
        if (path.basename(relative) === ".gitignore" && (file.data.includes(0) || !Buffer.from(file.data.toString("utf8")).equals(file.data))) throw new Error("existing gitignore has an unsupported encoding; initialization refused");
        const bigEndian = file.data.length % 2 === 0 ? Buffer.from(file.data).swap16().toString("utf16le") : "";
        if (secret(file.data.toString("utf8")) || secret(file.data.toString("utf16le")) || secret(bigEndian)) {
          if (entry.name === ".gitignore") throw new Error("existing gitignore matches secret patterns; initialization refused");
          ignored.push(relative);
        } else files.push(file);
      } else ignored.push(relative);
    }
  };
  await walk("");
  return { directories, files: files.sort((a, b) => a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0), ignored: ignored.sort() };
}

function gitEnvironment(): Partial<NodeJS.ProcessEnv> {
  const env: Partial<NodeJS.ProcessEnv> = {};
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) env[key] = undefined;
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", ...controllerCommitIdentityEnv() };
}
async function git(cwd: string, args: string[], assertCurrent?: () => void) {
  assertCurrent?.();
  const result = await realExec("git", args, cwd, gitEnvironment(), { timeoutMs: 15_000, maxOutputBytes: 256_000 });
  if (result.code !== 0) throw new Error("local repository preparation failed; no file contents were reported");
  return result.stdout.trim();
}
function ignoreLiteral(relative: string) {
  return "/" + relative.replace(/[\\*?\[\]#! ]/g, "\\$&");
}

function baselineIgnore(ignored: readonly string[], directory = "") {
  const prefix = directory ? directory + "/" : "";
  const paths = ignored.filter(relative => relative.startsWith(prefix)).map(relative => ignoreLiteral(relative.slice(prefix.length)));
  return "\n# Delegatus baseline exclusions\n" + BASELINE_IGNORE_PATTERNS.join("\n") + "\n" + paths.join("\n") + "\n";
}

function completeReport(initialization: RepositoryInitialization) {
  return { summary: "Delegatus створив перший локальний коміт.", sections: [
    { heading: "Файли в коміті", items: initialization.committedFiles.map(label) },
    { heading: "Виключені шляхи", items: initialization.ignoredPaths.map(label) },
    { heading: "Стандартні виключення", items: initialization.defaultIgnorePatterns },
  ] };
}

async function appendIgnore(root: string, original: Snapshot, text: string) {
  const file = await fs.open(path.join(root, original.relative), constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== original.dev || stat.ino !== original.ino || stat.size !== original.size || stat.mtimeMs !== original.mtimeMs) throw new Error("project gitignore changed during initialization; retry");
    await file.writeFile(text);
  } finally { await file.close(); }
}

async function report(root: string, initialization: RepositoryInitialization, assertCurrent?: () => void) {
  return waitForStateLock("pipelines.repository-initialization", () => {
    assertCurrent?.();
    globalCache("project-info-cwd-v2").delete(root);
    recordProjectSuccessions([projectSuccessionFor(directoryProjectId(root), root)]);
    // Channels must be initialized before the report's SQL transaction opens.
    readBridgeChannel();
    assertCurrent?.();
    appendBridgeReports([{
      key: "repository-initialized:" + initialization.commit, project: initialization.project,
      class: "status", at: new Date().toISOString(),
      body: "Delegatus створив локальний Git-репозиторій, гілку main і перший коміт. Перелік файлів і виключень — у повному звіті. Віддалений репозиторій можна додати за вашим запитом.",
      complete: completeReport(initialization),
    }]);
  });
}

type DirectoryIdentity = { dev: number; ino: number };
type PreparedIdentity = { directory: DirectoryIdentity; digest: string };
type ScratchIdentity = { name: string; directory: DirectoryIdentity; metadata: DirectoryIdentity };
export interface RepositoryInitializationOperation {
  id: string;
  assertCurrent(): void;
  scratch?: ScratchIdentity;
  recordScratch(value: ScratchIdentity): Promise<void>;
  prepared: PreparedIdentity | null;
  recordPrepared(value: PreparedIdentity): Promise<void>;
}

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
// Older checkpoints moved the metadata out of the scratch tree first.
const legacyPreparedName = (root: string, id: string, identity: PreparedIdentity) =>
  path.join(path.dirname(root), `.delegatus-initialization-${id}-${identity.directory.ino}`);

function directoryIdentity(location: string): DirectoryIdentity {
  const stat = fsSync.lstatSync(location);
  if (!stat.isDirectory()) throw new Error("project staging directory changed");
  return { dev: stat.dev, ino: stat.ino };
}

function verifyDirectory(location: string, expected: DirectoryIdentity) {
  const current = directoryIdentity(location);
  if (current.dev !== expected.dev || current.ino !== expected.ino) throw new Error("project staging identity changed");
}

function scratchPath(root: string, scratch: ScratchIdentity) {
  if (!/^\.delegatus-initial-repository-[A-Za-z0-9_-]+$/.test(scratch.name)) throw new Error("invalid repository staging name");
  return path.join(path.dirname(root), scratch.name);
}

const OWNER = ".delegatus-initialization-owner";

function verifyScratch(root: string, scratch: ScratchIdentity, id: string, installed: boolean) {
  const location = scratchPath(root, scratch);
  verifyDirectory(location, scratch.directory);
  const marker = path.join(location, OWNER);
  const stat = fsSync.lstatSync(marker);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== id.length || fsSync.readFileSync(marker, "utf8") !== id)
    throw new Error("project staging owner changed");
  const metadata = path.join(location, ".git");
  if (!installed) verifyDirectory(metadata, scratch.metadata);
  else if (fsSync.lstatSync(metadata, { throwIfNoEntry: false })) throw new Error("project staging metadata replaced");
  return location;
}

async function retireScratch(root: string, operation: RepositoryInitializationOperation, installed: boolean) {
  const scratch = operation.scratch;
  if (!scratch) return;
  operation.assertCurrent();
  if (!fsSync.lstatSync(scratchPath(root, scratch), { throwIfNoEntry: false })) return;
  const location = verifyScratch(root, scratch, operation.id, installed);
  await fs.rm(location, { recursive: true });
}

// Re-run the same bounded selection on recovery. A newly ignored file, a
// nested checkout or a changed directory invalidates the prepared baseline.
function snapshotDigest(data: Awaited<ReturnType<typeof snapshot>>) {
  return digest(JSON.stringify([
    data.directories.slice().sort((a, b) => a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0),
    data.files.map(file => [file.relative, file.dev, file.ino, file.mode, digest(file.data)]),
    data.ignored.filter(name => !name.startsWith(".delegatus-initialization")),
  ]));
}

/** Installation consumes only the verified metadata in one exclusive rename.
 * The recorded worktree copy can be retired on either side of a restart. */
export async function recoverProjectRepository(root: string, operation: RepositoryInitializationOperation): Promise<PipelineRepoPreflight> {
  const { prepared, assertCurrent } = operation;
  if (!prepared) throw new Error("project preparation is missing");
  const live = path.join(root, ".git");
  const staged = operation.scratch ? path.join(scratchPath(root, operation.scratch), ".git")
    : legacyPreparedName(root, operation.id, prepared);
  const verify = (location: string) => {
    if (location === staged && operation.scratch) verifyScratch(root, operation.scratch, operation.id, false);
    verifyDirectory(location, prepared.directory);
  };
  await assertSafeRepositoryRoot(root);
  await assertNoRepositoryAncestor(root);
  assertCurrent();
  const installed = await fs.lstat(live).then(() => true, error => { if (!missing(error)) throw error; return false; });
  const location = installed ? live : staged;
  verify(location);
  const marker = await readFile(location, MARKER, 16_000);
  if (digest(marker.data) !== prepared.digest) throw new Error("project initialization marker changed");
  const saved = JSON.parse(marker.data.toString("utf8")) as RepositoryInitialization & { operationId: string; snapshot: string };
  if (saved.operationId !== operation.id || saved.project !== localRepositoryProjectId(root)
    || await git(root, ["--git-dir=" + location, "rev-parse", "--verify", "HEAD^{commit}"], assertCurrent) !== saved.commit)
    throw new Error("project initialization custody changed");
  if (!installed) {
    if (snapshotDigest(await snapshot(root)) !== saved.snapshot) throw new Error("project changed during preparation");
    await assertNoRepositoryAncestor(root);
    assertCurrent();
    verify(staged);
    if (!publishNoReplace(staged, live)) throw new Error("project Git metadata changed");
  }
  assertCurrent();
  verify(live);
  const initialization = await readRepositoryInitialization(root);
  if (!initialization || initialization.commit !== saved.commit) throw new Error("project initialization receipt changed");
  await retireScratch(root, operation, true);
  await report(root, initialization, assertCurrent);
  const ready = await preflightPipelineRepo(root);
  assertCurrent();
  return ready.ok ? { ...ready, repositoryInitialization: initialization } : ready;
}

export async function readRepositoryInitialization(root: string): Promise<RepositoryInitialization | undefined> {
  try {
    if (!(await fs.lstat(path.join(root, ".git"))).isDirectory()) return;
    const marker = await readFile(root, ".git/" + MARKER, 16_000);
    if (marker.size > 16_000) return;
    const value = JSON.parse(marker.data.toString("utf8")) as RepositoryInitialization;
    if (!/^[a-f0-9]{40}$/.test(value.commit) || value.project !== localRepositoryProjectId(root)
      || ![value.committedFiles, value.ignoredPaths, value.defaultIgnorePatterns].every(items => Array.isArray(items) && items.every(item => typeof item === "string" && !secret(item)))) return;
    bridgeReportComplete(completeReport(value), true);
    return { message: INITIALIZED_MESSAGE, project: value.project, commit: value.commit, committedFiles: value.committedFiles, ignoredPaths: value.ignoredPaths, defaultIgnorePatterns: value.defaultIgnorePatterns };
  } catch (error) { if (missing(error)) return; throw new Error("project initialization receipt cannot be read safely"); }
}

/** Picker checks are read-only. Only pipeline creation installs a ready commit. */
export async function preparePipelineRepository(
  rawPath: string,
  initialize = true,
  options: Parameters<typeof preflightPipelineRepo>[2] = {},
  operation?: RepositoryInitializationOperation,
): Promise<PipelineRepoPreflight> {
  return withViewerOperation("pipelines.repository-initialization", async () => {
    const admission = await preflightPipelineRepo(rawPath, undefined, options);
    operation?.assertCurrent();
    if (admission.ok) {
      const requested = rawPath.trim();
      const expanded = requested === "~" || requested.startsWith("~/") ? path.join(os.homedir(), requested.slice(1)) : requested;
      const candidate = await canonical(expanded);
      if (candidate !== await canonical(admission.repoDir)) return {
        ok: false, code: "initialization_refused", path: candidate,
        detail: "initialization refused inside an existing repository's working tree; select its repository root",
      };
      const previous = initialize && !operation ? await readRepositoryInitialization(admission.repoDir) : undefined;
      if (previous) { await report(admission.repoDir, previous); return { ...admission, repositoryInitialization: previous }; }
      return admission;
    }
    if (admission.code !== "not_git") {
      // A .git file that leads nowhere has its own wording in some Git versions.
      if (admission.code !== "probe_failed" || !namesBrokenGitMetadata(admission.detail ?? "")) return admission;
      const folder = await canonical(admission.path);
      if (await gitMetadataState(path.join(folder, ".git")) !== "may-hold-history") return admission;
      return { ok: false, code: "initialization_refused", path: folder, detail: await brokenGitMetadataMessage(folder) };
    }
    const candidate = await fs.realpath(admission.path);
    let temporary: string | undefined;
    let scratch: fsSync.Stats | undefined;
    let ownedScratch: ScratchIdentity | undefined;
    let directory: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      await assertSafeRepositoryRoot(candidate);
      await assertNoRepositoryAncestor(candidate);
      try {
        await fs.access(candidate, constants.W_OK | constants.X_OK);
        await fs.access(path.dirname(candidate), constants.W_OK | constants.X_OK);
      } catch { throw new Error("project directory or its worktree parent is not writable"); }
      directory = process.platform === "linux" ? await fs.open(candidate, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
      const initialRoot = await fs.lstat(candidate);
      const stableRoot = directory ? "/proc/self/fd/" + directory.fd : candidate;
      const assertRoot = async () => {
        const current = await fs.lstat(candidate);
        const held = directory ? await directory.stat() : initialRoot;
        if (!current.isDirectory() || current.dev !== initialRoot.dev || current.ino !== initialRoot.ino || held.dev !== initialRoot.dev || held.ino !== initialRoot.ino) throw new Error("project directory identity changed during initialization; retry");
        operation?.assertCurrent();
      };
      await assertRoot();
      const unfinished = await ownMetadata(candidate);
      if (operation && unfinished) throw new Error("project Git metadata already exists");
      try {
        const ignore = await fs.lstat(path.join(candidate, ".gitignore"));
        if (!ignore.isFile() || ignore.nlink !== 1 || ignore.size > limit("LLV_PIPELINE_INIT_MAX_FILE_BYTES", 2 * 1024 * 1024)) throw new Error("existing gitignore cannot be merged safely; initialization refused");
      } catch (error) { if (!missing(error)) throw error; }
      const data = await snapshot(candidate);
      if (!initialize) return { ok: true, repoDir: candidate, gitCommonDir: path.join(candidate, ".git"), worktreeParent: path.dirname(candidate) };
      operation?.assertCurrent();
      const fingerprint = operation && snapshotDigest(data);
      // A prior process may have stopped while copying the snapshot. Only
      // the recorded private tree is eligible for cleanup.
      if (operation) await retireScratch(candidate, operation, false);
      temporary = await fs.mkdtemp(path.join(path.dirname(candidate), ".delegatus-initial-repository-"));
      scratch = await fs.lstat(temporary);
      if (operation) {
        const metadata = path.join(temporary, ".git");
        await fs.mkdir(metadata, { mode: 0o700 });
        await fs.writeFile(path.join(temporary, OWNER), operation.id, { flag: "wx" });
        ownedScratch = { name: path.basename(temporary), directory: { dev: scratch.dev, ino: scratch.ino },
          metadata: directoryIdentity(metadata) };
        await operation.recordScratch(ownedScratch);
        operation = { ...operation, scratch: ownedScratch };
        operation.assertCurrent();
        verifyScratch(candidate, ownedScratch, operation.id, false);
      }
      await git(temporary, ["init", "--initial-branch=main", "--template="], operation?.assertCurrent);
      const originalIgnore = data.files.find(file => file.relative === ".gitignore");
      const prefix = originalIgnore?.data.toString("utf8") ?? "";
      const appended = baselineIgnore(data.ignored);
      const ignore = prefix + appended;
      if (secret(ignore)) throw new Error("existing gitignore cannot be merged safely; initialization refused");
      // Respect the folder's existing ignore rules as well as the safety policy.
      for (const file of data.files.filter(file => path.basename(file.relative) === ".gitignore")) {
        const destination = path.join(temporary, file.relative);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, file.data, { mode: file.mode & 0o777 });
      }
      operation?.assertCurrent();
      const ignored = data.files.length ? await realExec("git", ["-c", "core.quotePath=false", "check-ignore", "--no-index", "--", ...data.files.map(file => "./" + file.relative)], temporary, gitEnvironment()) : { code: 1, stdout: "" };
      if (ignored.code !== 0 && ignored.code !== 1) throw new Error("local repository ignore check failed");
      const userIgnored = new Set(ignored.stdout.split("\n").filter(Boolean).map(line => (line.startsWith('"') ? JSON.parse(line) as string : line).replace(/^\.\//, "")));
      if (data.files.some(file => file.relative !== ".gitignore" && path.basename(file.relative) === ".gitignore" && userIgnored.has(file.relative))) throw new Error("existing gitignore is excluded by parent rules and cannot be merged safely; initialization refused");
      data.ignored.push(...userIgnored);
      const selected = data.files.filter(file => !userIgnored.has(file.relative) || file.relative === ".gitignore");
      for (const file of selected) {
        if (file.relative === ".gitignore") continue;
        const destination = path.join(temporary, file.relative);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, file.data, { mode: file.mode & 0o777 });
        if (!operation && path.basename(file.relative) === ".gitignore") await fs.appendFile(destination, baselineIgnore(data.ignored, path.posix.dirname(file.relative)));
      }
      if (operation) {
        // Keep all user files byte-for-byte, including every .gitignore.
        await fs.mkdir(path.join(temporary, ".git", "info"), { recursive: true });
        await fs.writeFile(path.join(temporary, ".git", "info", "exclude"), baselineIgnore(data.ignored), { flag: "wx" });
      } else await fs.writeFile(path.join(temporary, ".gitignore"), ignore, { mode: originalIgnore ? originalIgnore.mode & 0o777 : 0o644 });
      const committedFiles = operation
        ? selected.filter(file => !userIgnored.has(file.relative)).map(file => file.relative)
        : [".gitignore", ...selected.filter(file => file.relative !== ".gitignore").map(file => file.relative)].sort();
      const sizes = operation ? selected.map(file => file.size) : [Buffer.byteLength(ignore), ...selected.filter(file => file.relative !== ".gitignore").map(file =>
        file.size + (path.basename(file.relative) === ".gitignore" ? Buffer.byteLength(baselineIgnore(data.ignored, path.posix.dirname(file.relative))) : 0))];
      if (committedFiles.length > limit("LLV_PIPELINE_INIT_MAX_FILES", 2000)) throw new Error("project exceeds the initial commit file-count bound");
      if (sizes.some(size => size > limit("LLV_PIPELINE_INIT_MAX_FILE_BYTES", 2 * 1024 * 1024))) throw new Error("project baseline exceeds the initial commit per-file size bound");
      if (sizes.reduce((total, size) => total + size, 0) > limit("LLV_PIPELINE_INIT_MAX_BYTES", 32 * 1024 * 1024)) throw new Error("project exceeds the initial commit size bound");
      // Hash the inspected bytes directly. Repository attributes must not transform
      // them or run filters while preparing the first commit.
      const hashes = committedFiles.length ? (await git(temporary, ["hash-object", "--no-filters", "-w", "--", ...committedFiles], operation?.assertCurrent)).split("\n") : [];
      if (hashes.length !== committedFiles.length || hashes.some(hash => !/^[a-f0-9]{40}$/.test(hash))) throw new Error("local repository snapshot hashing failed");
      const modes = new Map(selected.map(file => [file.relative, file.mode]));
      if (committedFiles.length) await git(temporary, ["update-index", "--add", ...committedFiles.flatMap((file, index) =>
        ["--cacheinfo", ((modes.get(file) ?? 0o644) & 0o111 ? "100755" : "100644") + "," + hashes[index] + "," + file])], operation?.assertCurrent);
      await git(temporary, ["-c", "commit.gpgsign=false", "commit", ...(operation ? ["--allow-empty"] : []), "-m", "Initialize project with a safe Delegatus baseline"], operation?.assertCurrent);
      const commit = await git(temporary, ["rev-parse", "HEAD"], operation?.assertCurrent);
      const project = localRepositoryProjectId(candidate);
      if (!project) throw new Error("local repository identity could not be resolved");
      const initialization: RepositoryInitialization = {
        message: INITIALIZED_MESSAGE, project, commit, committedFiles, ignoredPaths: [...new Set(data.ignored)].sort().map(label), defaultIgnorePatterns: [...BASELINE_IGNORE_PATTERNS],
      };
      try { bridgeReportComplete(completeReport(initialization), true); }
      catch { throw new Error("project exceeds the initial commit path-list bound"); }
      const prepared = temporary;
      return await withFileTransaction(path.join(stableRoot, ".delegatus-initialization"), "project initialization is already in progress; retry", async () => {
        operation?.assertCurrent();
        const marker = JSON.stringify({ ...initialization, ...(operation ? { operationId: operation.id, snapshot: fingerprint } : {}) });
        await fs.writeFile(path.join(prepared, ".git", MARKER), marker, { flag: "wx" });
        // A fresh repository probe and file identities fence changes during preparation.
        const current = await preflightPipelineRepo(candidate);
        if (current.ok && !operation) return preparePipelineRepository(candidate);
        if (current.ok) throw new Error("repository identity changed during initialization");
        if (current.code !== "not_git") throw new Error("repository identity changed during initialization; retry");
        await assertSafeRepositoryRoot(candidate);
        for (const directory of data.directories) {
          const current = await fs.lstat(path.join(candidate, directory.relative));
          if (!current.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino) throw new Error("project directory identity changed during initialization; retry");
        }
        for (const file of data.files) {
          const current = await fs.lstat(path.join(candidate, file.relative));
          if (current.dev !== file.dev || current.ino !== file.ino || current.mtimeMs !== file.mtimeMs || current.size !== file.size) throw new Error("project changed during initialization; retry");
        }
        const finalProbe = await preflightPipelineRepo(candidate);
        if (finalProbe.ok || finalProbe.code !== "not_git") throw new Error("repository identity changed during initialization; retry");
        // A .git entry that was not there, or not like this, belongs to somebody else.
        const assertMetadata = async () => {
          if (await ownMetadata(candidate) !== unfinished) throw new Error("Git metadata changed during initialization; retry");
        };
        await assertMetadata();
        await assertRoot();
        await assertNoRepositoryAncestor(candidate);
        if (operation) {
          const metadata = path.join(prepared, ".git");
          const identity = await fs.lstat(metadata);
          const retained = { directory: { dev: identity.dev, ino: identity.ino }, digest: digest(marker) };
          operation.assertCurrent();
          // Transfer cleanup to recovery before the checkpoint write. A
          // process exit on either side leaves the same recorded scratch tree.
          verifyScratch(candidate, operation.scratch!, operation.id, false);
          temporary = undefined;
          await operation.recordPrepared(retained);
          return recoverProjectRepository(candidate, { ...operation, prepared: retained });
        }
        for (const file of selected.filter(file => file.relative !== ".gitignore" && path.basename(file.relative) === ".gitignore")) {
          await appendIgnore(stableRoot, file, baselineIgnore(data.ignored, path.posix.dirname(file.relative)));
        }
        if (originalIgnore) await appendIgnore(stableRoot, originalIgnore, appended);
        else await fs.writeFile(path.join(stableRoot, ".gitignore"), ignore, { flag: "wx" });
        await assertRoot();
        await assertNoRepositoryAncestor(candidate);
        await assertMetadata();
        const live = path.join(stableRoot, ".git"), aside = path.join(prepared, ".git", UNFINISHED_METADATA);
        if (unfinished) await fs.rename(live, aside);
        try {
          // Judge it again where nobody else writes: a commit may have landed
          // between the last look and the move.
          if (unfinished && await gitMetadataState(aside) !== "unfinished") throw new Error("Git metadata changed during initialization; retry");
          await fs.rename(path.join(prepared, ".git"), live);
        } catch (error) {
          if (unfinished) {
            // Until it is back in place, the cleanup below must not take it.
            temporary = undefined;
            await fs.rename(aside, live);
            temporary = prepared;
          }
          throw error;
        }
        await assertRoot();
        await report(candidate, initialization);
        const ready = await preflightPipelineRepo(candidate);
        return ready.ok ? { ...ready, repositoryInitialization: initialization } : ready;
      });
    } catch (error) {
      return { ok: false, code: "initialization_refused", path: candidate,
        detail: error instanceof Error && /^(?:initialization refused|project |existing gitignore|invalid repository|local repository|repository identity|Git metadata)/.test(error.message)
          ? error.message : "repository initialization refused; the folder could not be prepared safely" };
    } finally {
      await directory?.close();
      if (temporary && scratch) {
        const current = await fs.lstat(temporary).catch(() => null);
        if (current?.isDirectory() && current.ino === scratch.ino && current.dev === scratch.dev) {
          let owned = true;
          if (ownedScratch && operation) {
            try { verifyScratch(candidate, ownedScratch, operation.id, false); }
            catch { owned = false; }
          }
          if (owned) await fs.rm(temporary, { recursive: true, force: true });
        }
      }
    }
  });
}
