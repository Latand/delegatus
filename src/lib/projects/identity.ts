import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface RepositoryProjectIdentity {
  project: string;
  displayName: string;
  canonicalRemote: string;
}

export const UNRESOLVED_PROJECT = "project_unresolved";
export const UNRESOLVED_PROJECT_NAME = "Unresolved project";

export interface DirectoryProjectIdentity {
  project: string;
  displayName: string;
  missingRoot?: string;
}

/** Both durable project id shapes the resolver mints: repository identities
    and directory identities. Everything else is an operator alias slug. */
export function isCanonicalProjectId(project: string): boolean {
  return /^(?:repo|dir)-[0-9a-f]{32}$/.test(project);
}

/** Repository identities only — the shape eligible for repository-binding
    convergence. Directory identities never converge through bindings: a
    folder group and a repository must stay distinct projects no matter which
    sessions inside them share a repository. */
export function isRepositoryProjectId(project: string): boolean {
  return /^repo-[0-9a-f]{32}$/.test(project);
}

export function resolveProjectRoot(folder: string): { resolved: string; missingRoot?: string } {
  try { return { resolved: fs.realpathSync.native(folder) }; }
  catch (error) {
    const resolved = path.resolve(folder);
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { resolved, missingRoot: resolved } : { resolved };
  }
}

/** Stable identity for a cwd with no repository (operator decision,
    2026-08-04): the directory itself is the project, so sessions in plain
    folders group by folder instead of pooling in "Unresolved project". The
    home directory gets a `home-` prefixed name — bare "latand" would read
    like a repository. */
export function projectIdentityFromDirectory(cwd: string): DirectoryProjectIdentity | null {
  const { resolved, missingRoot } = resolveProjectRoot(cwd);
  const base = path.basename(resolved);
  if (!base || resolved === path.sep) return null;
  const displayName = resolved === os.homedir() ? `home-${base}` : base;
  return { project: directoryProjectId(resolved), displayName, ...(missingRoot ? { missingRoot } : {}) };
}

/** The durable id of a directory identity, over an already-resolved path.
    Exported because a recognizer whose whole purpose is surviving the
    directory's deletion cannot go through {@link projectIdentityFromDirectory}:
    that one resolves symlinks while the path exists and stops resolving once it
    is gone, so the same directory would mint two different ids across the
    deletion boundary. Such a caller resolves the path itself, once, and asks
    for the digest — which keeps the id shape defined in exactly one place. */
export function directoryProjectId(resolvedPath: string): string {
  return `dir-${crypto.createHash("sha256").update(`dir:${resolvedPath}`).digest("hex").slice(0, 32)}`;
}

export function displayNameFromProjectIdentity(project: string): string {
  if (project === UNRESOLVED_PROJECT) return UNRESOLVED_PROJECT_NAME;
  return project;
}

/* Every project lookup reads the same few git metadata files: the `.git`
   pointer, `commondir` and the shared `config`. Their text is kept under the
   file's stat identity, so an unchanged file costs one stat. Git replaces its
   config through a rename, which changes the inode; an edit in place changes
   the size or a timestamp. A file touched a moment ago is not kept, because a
   second edit in the same clock tick could share its timestamps. */
const MAX_METADATA_FILES = 1_024;
const MAX_METADATA_CHARS = 64 * 1024;
const METADATA_SETTLED_MS = 100;
const metadataTexts = new Map<string, { identity: string; text: string }>();

function statIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Text of a small git metadata file. `observed` is a stat the caller already
    made of this very path. Throws as `readFileSync` does when it is missing. */
export function gitMetadataText(filename: string, observed?: fs.BigIntStats): string {
  const stat = observed ?? fs.statSync(filename, { bigint: true });
  const identity = statIdentity(stat);
  const held = metadataTexts.get(filename);
  if (held?.identity === identity) return held.text;
  const text = fs.readFileSync(filename, "utf8");
  metadataTexts.delete(filename);
  if (text.length <= MAX_METADATA_CHARS && Date.now() - Number(stat.ctimeMs) > METADATA_SETTLED_MS) {
    if (metadataTexts.size >= MAX_METADATA_FILES) metadataTexts.delete(metadataTexts.keys().next().value!);
    metadataTexts.set(filename, { identity, text });
  }
  return text;
}

/* Every real git directory carries HEAD; tooling sometimes plants a vestigial
   `.git/` holding only auxiliary files (a bare `info/exclude` in the operator's
   home directory swallowed 1000+ conversations into "Unresolved project").
   Git itself refuses such a directory, so the identity walk must too — an
   unvalidated marker turns the whole subtree into a phantom repository root. */
function looksLikeGitDirectory(directory: string): boolean {
  try { return fs.statSync(path.join(directory, "HEAD"), { throwIfNoEntry: false })?.isFile() ?? false; }
  catch { return false; }
}

function gitDirectory(root: string): string | null {
  const marker = path.join(root, ".git");
  try {
    const stat = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isDirectory()) return looksLikeGitDirectory(marker) ? marker : null;
    if (!stat.isFile()) return null;
    const pointer = gitMetadataText(marker, stat).slice(0, 4096);
    const target = /^gitdir:\s*(.+?)\s*$/im.exec(pointer)?.[1];
    if (!target) return null;
    const resolved = path.resolve(root, target);
    return looksLikeGitDirectory(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export function repositoryRootForPath(cwd: string): string | null {
  let current = path.resolve(cwd);
  while (true) {
    if (gitDirectory(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function commonGitDirectory(directory: string): string {
  try {
    const pointer = path.join(directory, "commondir");
    const stat = fs.statSync(pointer, { bigint: true, throwIfNoEntry: false });
    if (!stat) return directory;
    const common = gitMetadataText(pointer, stat).trim();
    return common ? path.resolve(directory, common) : directory;
  } catch {
    return directory;
  }
}

export function repositoryGitDirectories(root: string): { gitDir: string; commonDir: string } | null {
  const gitDir = gitDirectory(root);
  return gitDir ? { gitDir, commonDir: commonGitDirectory(gitDir) } : null;
}

function originRemote(config: string): string | null {
  let origin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[\s*remote\s+"([^"]+)"\s*\]\s*$/i.exec(line);
    if (section) {
      origin = section[1] === "origin";
      continue;
    }
    if (/^\s*\[/.test(line)) {
      origin = false;
      continue;
    }
    if (!origin) continue;
    const value = /^\s*url\s*=\s*(.*?)\s*$/i.exec(line)?.[1];
    const remote = value?.replace(/\s+[;#].*$/, "").trim();
    if (remote) return remote;
  }
  return null;
}

function canonicalRemote(remote: string, root: string): string | null {
  /* A remote with an explicit scheme must never reach the scp-like matcher:
     `https://host/team/repo` would otherwise parse as host `https`, minting a
     second identity for a repository that ssh clones resolve correctly. */
  const scp = /^[a-z][a-z0-9+.-]*:\/\//i.test(remote)
    ? null
    : /^(?:[^@\s]+@)?([^:/\s]+):(.+)$/.exec(remote);
  if (scp) {
    const host = scp[1]!.toLowerCase();
    const pathname = scp[2]!.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    return pathname ? `${host}/${pathname}` : null;
  }
  try {
    const url = new URL(remote);
    if (url.protocol === "file:") {
      const pathname = path.resolve(url.pathname).replace(/\.git$/i, "");
      return `file:${pathname}`;
    }
    const host = url.hostname.toLowerCase();
    const port = url.port ? `:${url.port}` : "";
    const pathname = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    return host && pathname ? `${host}${port}/${pathname}` : null;
  } catch {
    const pathname = path.resolve(root, remote).replace(/\.git$/i, "");
    return `file:${pathname}`;
  }
}

export function repositoryDisplayName(canonical: string, paths: Pick<typeof path, "basename"> = path): string | null {
  if (canonical.startsWith("local:") || canonical.startsWith("file:")) {
    const repositoryPath = canonical.slice(canonical.indexOf(":") + 1);
    return paths.basename(repositoryPath).trim() || repositoryPath.trim() || null;
  }
  const name = canonical.split("/").filter(Boolean).at(-1)?.trim();
  return name || null;
}

/** The one place a canonical remote becomes a durable repository identity, so
    every entry point below mints the same id for the same remote. */
function repositoryProjectIdentity(canonical: string): RepositoryProjectIdentity | null {
  const displayName = repositoryDisplayName(canonical);
  if (!displayName) return null;
  const digest = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return {
    project: `repo-${digest}`,
    displayName,
    canonicalRemote: canonical,
  };
}

/** The repository identity of a remote URL, for a caller that knows which
    repository it means but cannot read a `.git` to prove it — a PACKAGED
    RELEASE has no checkout of its own, so the identity of the code it runs is
    only recoverable from repository metadata that shipped with it. `root`
    resolves a relative or `file:` remote exactly as a checkout at that path
    would, so a clone and its packaged build converge on one id. */
export function projectIdentityFromRemote(remote: string, root: string): RepositoryProjectIdentity | null {
  const value = remote.trim();
  if (!value) return null;
  const canonical = canonicalRemote(value, root);
  return canonical ? repositoryProjectIdentity(canonical) : null;
}

/** The identity a repository at `root` holds while it has no `origin` — the
    one {@link projectIdentityFromRepositoryRoot} mints from its local path.
    Exported so a caller can recognise that id after an origin was added and the
    same checkout started resolving to the remote's identity (#1874). */
export function localRepositoryProjectId(root: string, resolved = false): string | null {
  return repositoryProjectIdentity(`local:${resolved ? root : realRoot(root)}`)?.project ?? null;
}

function realRoot(root: string): string {
  try {
    return fs.realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

export function projectIdentityFromRepositoryRoot(root: string): RepositoryProjectIdentity | null {
  const directories = repositoryGitDirectories(root);
  if (!directories) return null;
  let config: string;
  try {
    config = gitMetadataText(path.join(directories.commonDir, "config"));
  } catch {
    return null;
  }
  const remote = originRemote(config);
  const canonical = remote ? canonicalRemote(remote, root) : `local:${realRoot(root)}`;
  return canonical ? repositoryProjectIdentity(canonical) : null;
}
