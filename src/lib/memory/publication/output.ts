import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { ProfileError, PROFILE_REF } from "../localProfile/format";
import { blobId, bundleResponse, objectId } from "../localProfile/repository";
import type { Files } from "./privacy";

export type Target = { kind: "file" } | { kind: "repository"; url: string };
export function destination(raw: string) {
  const invalid = () => new ProfileError("invalid_public_remote", 400);
  const scp = /^git@([\w.-]+):([\w./-]+)$/u.exec(raw);
  let url: URL;
  try { url = new URL(scp ? "ssh://git@" + scp[1] + "/" + scp[2] : raw); } catch { throw invalid(); }
  if (!["https:", "ssh:"].includes(url.protocol) || url.password || url.search || url.hash ||
    (url.username && (url.protocol !== "ssh:" || url.username !== "git")) ||
    !/^[a-z0-9.-]+$/iu.test(url.hostname) || !/^\/(?:[\w.-]+\/)+[\w.-]+\/?$/u.test(url.pathname)) throw invalid();
  url.hostname = url.hostname.toLowerCase().replace(/\.+$/u, "");
  if (url.protocol === "ssh:" && url.port === "22") url.port = "";
  if (url.hostname === "www.github.com") url.hostname = "github.com";
  if (url.hostname === "ssh.github.com" && url.protocol === "ssh:" && url.port === "443") {
    url.hostname = "github.com";
    url.port = "";
  }
  if (url.protocol === "ssh:" && url.port) throw invalid();
  const github = url.hostname === "github.com";
  const name = url.pathname.slice(1).replace(/\/$/u, "").replace(/\.git$/iu, "");
  if (name.split("/").some(segment => !segment || segment === "." || segment === "..")) throw invalid();
  if (github && (url.port || name.split("/").length !== 2)) throw invalid();
  const origin = "https://" + url.host;
  const fullName = github ? name.toLowerCase() : name;
  return { url: origin + "/" + fullName + ".git", canonical: (url.host + "/" + name).toLowerCase(), origin, fullName, github };
}

export async function checkTarget(target: Target, privateRemotes: string[], request: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  if (target.kind === "file") return null;
  const remote = destination(target.url);
  for (const privateRemote of privateRemotes) {
    const privateKey = projectIdentityFromRemote(privateRemote, ".")?.canonicalRemote.toLowerCase();
    let normalized = privateKey;
    try { normalized = destination(privateRemote).canonical; } catch { /* S2 may bind another transport. */ }
    if (normalized === remote.canonical || privateKey === remote.canonical) throw new ProfileError("private_profile_remote", 409);
  }
  const endpoint = remote.github ? "https://api.github.com/repos/" + remote.fullName
    : remote.origin + "/api/v4/projects/" + encodeURIComponent(remote.fullName);
  try {
    const response = await request(endpoint, { redirect: "error", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(10_000) });
    if (response.ok) {
      const body = await response.json();
      const matches = remote.github
        ? body.private === false && body.full_name?.toLowerCase() === remote.fullName
        : body.path_with_namespace === remote.fullName && body.http_url_to_repo === remote.url;
      if (matches && body.visibility === "public") return remote;
    }
  } catch { /* Missing or unreadable visibility evidence also closes the gate. */ }
  throw new ProfileError("repository_not_public", 409);
}

export interface OutputPorts {
  /** Fixture forges and transports can be exercised without contacting a configured host. */
  request?: (url: string, init: RequestInit) => Promise<Response>;
  transport?: (url: string) => string;
}
export async function emitPublicTree(files: Files, target: Target, parent: string | null, at: string,
  authorize: () => Promise<string[]>, ports: OutputPorts = {}) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "public-profile-"));
  let streaming = false;
  try {
    const cwd = path.join(scratch, "tree");
    await mkdir(cwd);
    const deadline = Date.now() + 90_000;
    // Consult the owner's HTTPS credential helpers only inside a credential lookup.
    // URL rewrites and push settings from user Git config cannot redirect the push.
    const verified = target.kind === "repository" ? await checkTarget(target, await authorize(), ports.request) : null;
    const helpers: string[] = [];
    if (verified) {
      helpers.push("-c", 'credential.helper=!f() { if test "$1" = get; then unset GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT; git credential fill; fi; }; f');
      if (verified.github) helpers.push("-c", "credential.helper=!gh auth git-credential");
    }
    const git = async (args: string[]) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ProfileError("git_deadline", 503);
      try {
        const { stdout } = await promisify(execFile)("git", ["-c", "core.hooksPath=" + os.devNull,
          "-c", "core.attributesFile=" + os.devNull, "-c", "core.autocrlf=false", "-c", "http.followRedirects=false",
          ...helpers, ...args], {
          cwd, encoding: "utf8", timeout: remaining, maxBuffer: 1024 * 1024,
          env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: process.env.HOME, LC_ALL: "C",
            GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
            XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
            GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at,
            GIT_ALLOW_PROTOCOL: ports.transport ? "file" : "https", ...controllerCommitIdentityEnv() },
        });
        return stdout.trimEnd();
      } catch { throw new ProfileError("git_" + args[0].replaceAll("-", "_"), 503); }
    };
    await git(["init", "--quiet", "--initial-branch=main", "--object-format=sha1", "--template="]);
    const remote = verified ? ports.transport?.(verified.url) ?? verified.url : null;
    let tip: string | null = null;
    if (remote) {
      const refs = await git(["ls-remote", "--refs", "--", remote]);
      const entries = refs.split("\n").filter(Boolean);
      if (entries.length && entries.some(line => line.split("\t")[1] !== PROFILE_REF)) throw new ProfileError("remote_changed", 409);
      tip = entries[0]?.split("\t")[0] ?? null;
      if (tip && !objectId.test(tip) || parent && (!objectId.test(parent) || !tip)) throw new ProfileError("remote_changed", 409);
      if (parent) {
        await git(["fetch", "--no-tags", "--", remote, PROFILE_REF]);
        if (await git(["rev-parse", "FETCH_HEAD"]) !== tip) throw new ProfileError("remote_changed", 409);
      }
    }
    for (const [file, bytes] of files) {
      await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
      await writeFile(path.join(cwd, file), bytes, { mode: 0o600 });
    }
    await git(["add", "--force", "--", "."]);
    const entries = (await git(["ls-files", "--stage", "-z"])).split("\0").filter(Boolean);
    if (entries.length !== files.size || entries.some(line => {
      const [index, file] = line.split("\t");
      const bytes = files.get(file);
      return bytes === undefined || index !== "100644 " + blobId(bytes) + " 0";
    })) throw new ProfileError("public_tree_changed", 409);
    const tree = await git(["write-tree"]);
    const commit = await git(["commit-tree", tree, ...(remote && parent ? ["-p", parent] : []), "-m", "Publish memory profile"]);
    if (remote) {
      // A lost push acknowledgement can be reconciled using the deterministic commit.
      if (tip !== parent && tip !== commit) throw new ProfileError("remote_changed", 409);
      await checkTarget(target, await authorize(), ports.request);
      await authorize();
      if (tip !== commit) await git(["push", "--force-with-lease=" + PROFILE_REF + ":" + (parent ?? ""), "--", remote, commit + ":" + PROFILE_REF]);
      return { commit, response: null };
    }
    await git(["update-ref", PROFILE_REF, commit]);
    const bundle = path.join(scratch, "public.bundle");
    await git(["bundle", "create", bundle, PROFILE_REF]);
    await authorize();
    const response = bundleResponse(bundle, scratch);
    streaming = true;
    return { commit, response };
  } finally { if (!streaming) await rm(scratch, { recursive: true, force: true }); }
}
